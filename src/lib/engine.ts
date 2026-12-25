import type { Card, Prisma, User, Word } from "@prisma/client";
import { prisma } from "./db";
import { review, Rating } from "./fsrs";
import { generateSceneQuiz, gradeGuess, gradeSceneAnswer, optimizeCadence, pickNextWords } from "./llm";
import { sendWithPicture } from "./images";
import { sendDailyReminder, sendTemplate, templateParamText } from "./whatsapp";
import { LANGUAGE_NAMES, isRtl } from "./words";

/** A lesson is a chat of one-word turns; `done` marks the ones already answered. */
type Turn = { done?: boolean };
/** Free-recall review of an existing card: English scene + blanked sentence → produce the target word. */
export type ReviewQuizItem = Turn & {
  type: "review";
  cardId: string;
  prompt: string;
  reading?: string;
  answer: string;
  term?: string;
  translation?: string;
  transliteration?: string | null;
  attempts?: number;
};
/**
 * Guess-first introduction of an unseen word: the target word is shown and the
 * learner guesses its English meaning in a word. The guess is never rated.
 */
export type NewQuizItem = Turn & {
  type: "new";
  wordId: string;
  prompt: string;
  answer: string;
};
/**
 * Recall of a word introduced earlier in the same chat: English meaning → produce
 * the word. This is the word's first rated review and creates its card.
 */
export type RecallQuizItem = Turn & {
  type: "recall";
  wordId: string;
  prompt: string;
  answer: string;
};
export type QuizItem = ReviewQuizItem | NewQuizItem | RecallQuizItem;

export const SERVICE_WINDOW_MS = 23.5 * 3600_000;
const DAY_MS = 24 * 3600_000;
const STREAK_TO_UNLOCK_SECOND_MESSAGE = 4;
const BASE_TURNS = 2;
const MAX_TURNS = 4;
const STREAK_DAYS_PER_EXTRA_TURN = 5;
/** Local days a learner can miss in a row without losing the streak. */
const STREAK_GRACE_DAYS = 1;

/** Words per lesson: two, plus one for every five days of streak, at most four. */
export function lessonTurns(streak: number): number {
  return Math.min(MAX_TURNS, BASE_TURNS + Math.floor(Math.max(0, streak) / STREAK_DAYS_PER_EXTRA_TURN));
}

/** True when the learner sent an inbound message recently enough for a free-form WhatsApp send. */
export function isWithinServiceWindow(lastInboundAt: Date | null, now = new Date()): boolean {
  if (!lastInboundAt) return false;
  return now.getTime() - lastInboundAt.getTime() < SERVICE_WINDOW_MS;
}

export async function hasOpenServiceWindow(userId: string, now = new Date()): Promise<boolean> {
  const lastInbound = await prisma.message.findFirst({
    where: { userId, direction: "in" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  return isWithinServiceWindow(lastInbound?.createdAt ?? null, now);
}

export function localParts(timezone: string, date = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hour: "numeric",
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = Object.fromEntries(fmt.formatToParts(date).map((p) => [p.type, p.value]));
  return { hour: Number(parts.hour) % 24, dayKey: `${parts.year}-${parts.month}-${parts.day}` };
}

function startOfLocalDayUtc(timezone: string, date = new Date()): Date {
  // Approximation: walk back from `date` until the local day key changes.
  const { dayKey } = localParts(timezone, date);
  let d = new Date(date);
  while (localParts(timezone, new Date(d.getTime() - 3600_000)).dayKey === dayKey) {
    d = new Date(d.getTime() - 3600_000);
  }
  d.setMinutes(0, 0, 0);
  return d;
}

/** Streak after a graded reply: one per local day, and a single missed day doesn't break it. */
export function nextStreak(streak: number, lastAnsweredAt: Date | null, timezone: string, now = new Date()): number {
  if (!lastAnsweredAt) return 1;
  const todayStart = startOfLocalDayUtc(timezone, now);
  if (lastAnsweredAt >= todayStart) return streak;
  const oldestKept = new Date(todayStart.getTime() - (1 + STREAK_GRACE_DAYS) * DAY_MS);
  return lastAnsweredAt >= oldestKept ? streak + 1 : 1;
}

/**
 * One question of the chat, kept to a glance: two or three short lines.
 * One field per line (RTL script never shares a line with Latin text).
 */
export function formatTurn(item: QuizItem, word?: Word | null): string[] {
  if (item.type === "review") {
    if (item.attempts === undefined) return [item.prompt];
    return [item.prompt, ...(item.reading ? [item.reading] : [])];
  }
  if (item.type === "recall") return [item.prompt];
  return ["Guess the meaning:", ...(word ? termLines(word) : [item.prompt])];
}

/**
 * Deliver the quiz. Free-form text by default; when WHATSAPP_QUIZ_TEMPLATE names
 * an approved UTILITY template with a single {{1}} body variable, send through it
 * instead so the message is deliverable outside the 24h customer-service window
 * (template parameters can't contain newlines, so the quiz is flattened to one line).
 * A learner with an open window still gets the free-form message.
 */
async function sendQuiz(
  user: User,
  params: { body: string; quizText: string; quizItems: QuizItem[]; word: Word | null }
) {
  const { body, quizText, quizItems, word } = params;
  const template = process.env.WHATSAPP_QUIZ_TEMPLATE;
  // Inside the 24h window the free-form message is deliverable, carries the
  // picture, and doesn't depend on the template being approved.
  if (!template || (await hasOpenServiceWindow(user.id))) {
    return sendWithPicture(user, word, { body, kind: "quiz", quizItems });
  }
  return sendTemplate(
    user.phone,
    template,
    process.env.WHATSAPP_QUIZ_TEMPLATE_LANG ?? "en",
    [{ type: "body", parameters: [{ type: "text", text: templateParamText(quizText) }] }],
    { userId: user.id, kind: "quiz", body, quizItems }
  );
}

/**
 * Build the lesson and send its first question; each reply then gets feedback plus
 * the next question (see handleReply). Due cards come first as fill-in-the-blank
 * scenes, unseen words fill the remaining turns as a free guess, and each new word
 * is recalled once more before the chat ends.
 */
export async function sendLesson(user: User, opts: { includeNewWords: boolean }) {
  const turns = lessonTurns(user.streak);
  const dueCards = await prisma.card.findMany({
    where: { userId: user.id, state: { not: 0 }, due: { lte: new Date() } },
    orderBy: { due: "asc" },
    take: turns,
    include: { word: true },
  });

  const reviews: QuizItem[] = await Promise.all(dueCards.map(async (card): Promise<ReviewQuizItem> => {
    const { term, translation, transliteration, kind } = card.word;
    const { scene, sentence, reading } = await generateSceneQuiz({
      language: user.language,
      term,
      translation,
      transliteration,
      kind,
      level: user.level,
    });
    return {
      type: "review",
      cardId: card.id,
      prompt: `${scene}\n${sentence}`,
      reading,
      answer: transliteration ? `${term} (${transliteration})` : term,
      term,
      translation,
      transliteration,
      attempts: 0,
    };
  }));

  const newCount = opts.includeNewWords ? Math.min(turns - reviews.length, user.newWordsPerDay) : 0;
  const newWords = newCount > 0 ? await selectNewWords(user, newCount) : [];
  const guesses = newWords.map((w): NewQuizItem => ({
    type: "new",
    wordId: w.id,
    prompt: w.transliteration ? `Meaning of ${w.term} (${w.transliteration})?` : `Meaning of ${w.term}?`,
    answer: w.translation,
  }));
  const recalls = newWords.map((w): RecallQuizItem => ({
    type: "recall",
    wordId: w.id,
    prompt: `And how do you say "${w.translation}"?`,
    answer: w.transliteration ? `${w.term} (${w.transliteration})` : w.term,
  }));
  // A lone new word would be recalled right after its reveal; put a review in between.
  const spacer = guesses.length === 1 ? reviews.splice(-1) : [];
  const quizItems = [...reviews, ...guesses, ...spacer, ...recalls];

  if (quizItems.length === 0) return null;

  const [first] = quizItems;
  const quizText = formatTurn(first, first.type === "new" ? newWords[0] : null).join("\n");
  const message = await sendQuiz(user, {
    body: user.streak >= 2 ? `${user.streak}-day streak\n\n${quizText}` : quizText,
    quizText,
    quizItems,
    word: await questionWord(first),
  });

  // New words get no Card until their recall is graded (see handleReply), so an
  // unfinished chat doesn't consume words the learner never engaged with.
  return message;
}

/**
 * Send a lesson right now, outside the daily schedule (a verified learner signing
 * up again). Once it is out, older unanswered quizzes and reminders are closed so
 * the next reply grades this lesson; their due cards stay due.
 */
export async function sendLessonNow(user: User) {
  const lesson = await sendLesson(user, { includeNewWords: true });
  if (!lesson) return null;
  await prisma.message.updateMany({
    where: {
      userId: user.id,
      id: { not: lesson.id },
      direction: "out",
      kind: { in: ["quiz", "reminder"] },
      answered: false,
    },
    data: { answered: true },
  });
  return lesson;
}

/** Pick today's new items: prefer the weekly LLM-chosen queue, fall back to frequency order. */
async function selectNewWords(user: User, count: number) {
  const seen = await prisma.card.findMany({ where: { userId: user.id }, select: { wordId: true } });
  const seenIds = new Set(seen.map((s) => s.wordId));

  const queue: string[] = user.wordQueue ? JSON.parse(user.wordQueue) : [];
  const queuedUnseen = queue.filter((id) => !seenIds.has(id));
  if (queuedUnseen.length > 0) {
    const words = await prisma.word.findMany({ where: { id: { in: queuedUnseen.slice(0, count) } } });
    // Preserve queue order.
    return queuedUnseen
      .slice(0, count)
      .map((id) => words.find((w) => w.id === id))
      .filter((w): w is NonNullable<typeof w> => Boolean(w));
  }

  return prisma.word.findMany({
    where: { language: user.language, id: { notIn: [...seenIds] } },
    orderBy: { rank: "asc" },
    take: count,
  });
}

/** Weekly: have the LLM pick next week's new items based on recent performance. */
export async function refreshWordQueue(user: User) {
  const cards = await prisma.card.findMany({
    where: { userId: user.id },
    include: { word: true },
    orderBy: { lastReview: "desc" },
    take: 30,
  });
  const candidates = await prisma.word.findMany({
    where: { language: user.language, id: { notIn: cards.map((c) => c.wordId) } },
    orderBy: { rank: "asc" },
    take: 40,
  });
  if (candidates.length === 0) return;

  const weekCount = Math.min(user.newWordsPerDay * 7, candidates.length);
  const wordIds = await pickNextWords({
    language: user.language,
    level: user.level,
    performance: cards.map((c) => ({
      term: c.word.term,
      translation: c.word.translation,
      kind: c.word.kind,
      lapses: c.lapses,
      reps: c.reps,
    })),
    candidates: candidates.map((c) => ({
      id: c.id,
      term: c.term,
      translation: c.translation,
      kind: c.kind,
      rank: c.rank,
    })),
    count: weekCount,
  });
  if (wordIds.length > 0) {
    await prisma.user.update({ where: { id: user.id }, data: { wordQueue: JSON.stringify(wordIds) } });
  }
}

export type ReplyResult = {
  /** Feedback (plus the next question, if any) as one text message. */
  text: string;
  /**
   * The same reply in order, split where a picture belongs: when the next
   * question has a `word`, it is its own message, sent as that word's picture.
   */
  parts: { body: string; word: Word | null }[];
  /**
   * Puts the turn back as it was before this reply (lesson, card, streak), for
   * when the feedback could not be delivered: the learner's next reply is then
   * graded against the same question instead of one they never saw.
   */
  undo?: () => Promise<void>;
};

const say = (text: string): ReplyResult => ({ text, parts: text ? [{ body: text, word: null }] : [] });
const NOTHING = say("");

/**
 * Handle an inbound reply (already persisted by the webhook): launch a reminded
 * lesson, or grade the current turn of the pending lesson, update FSRS + streak,
 * and ask the next question.
 * Returns empty `text` when another delivery already claimed the turn or when a
 * reminder reply directly sent today's lesson.
 */
export async function handleReply(user: User, text: string): Promise<ReplyResult> {
  const pending = await prisma.message.findFirst({
    where: {
      userId: user.id,
      direction: "out",
      answered: false,
      OR: [
        { kind: "reminder" },
        { kind: "quiz", quizItems: { not: null } },
      ],
    },
    orderBy: { createdAt: "desc" },
  });

  if (!pending) {
    return say("No quiz pending — your next words arrive tomorrow morning. 📚");
  }

  const items = pending.quizItems === null ? [] : parseQuizItems(pending.quizItems);
  const index = items.findIndex((item) => !item.done);
  const where = { id: pending.id, answered: false, quizItems: pending.quizItems };

  if (pending.kind === "reminder" || index === -1) {
    // Atomically claim it so concurrent deliveries handle it once.
    const claimed = await prisma.message.updateMany({ where, data: { answered: true } });
    if (claimed.count === 0) return NOTHING;
    if (pending.kind !== "reminder") return say("Got it!");
    try {
      // Mark any older unanswered quizzes as answered so the learner's next reply
      // grades the fresh lesson we're about to send (their due cards stay due in FSRS).
      await prisma.message.updateMany({
        where: { userId: user.id, direction: "out", kind: "quiz", answered: false },
        data: { answered: true },
      });
      const sent = await sendLesson(user, { includeNewWords: true });
      return say(sent ? "" : "You're all caught up — no words due right now. 📚");
    } catch (err) {
      // Release the claim so a webhook retry can handle it.
      await prisma.message
        .update({ where: { id: pending.id }, data: { answered: false } })
        .catch((e) => console.error("failed to release pending claim", e));
      throw err;
    }
  }

  const item = items[index];
  const now = new Date();
  const rtl = isRtl(user.language);
  // One field per line (RTL script never shares a line with Latin text).
  let block: string[];
  const writes: ((tx: Prisma.TransactionClient) => Promise<unknown>)[] = [];
  const reverts: ((tx: Prisma.TransactionClient) => Promise<unknown>)[] = [];
  // A right answer needs no echo; a wrong one shows the word.
  const answerLines = (correct: boolean, term: string, transliteration: string | null | undefined, answer: string) =>
    correct ? ["✅"] : rtl ? ["❌ It's:", term, ...(transliteration ? [transliteration] : [])] : [`❌ It's: ${answer}`];

  if (item.type === "review") {
    const card = await prisma.card.findUnique({ where: { id: item.cardId }, include: { word: true } });
    const canRetry = item.attempts === 0;
    const result = await gradeSceneAnswer({
      language: user.language,
      scene: item.prompt,
      term: card?.word.term ?? item.term ?? item.answer,
      translation: card?.word.translation ?? item.translation ?? "",
      transliteration: card ? card.word.transliteration : item.transliteration,
      userReply: text,
      includeHint: canRetry,
    });
    if (!result.correct && canRetry) {
      const hinted = JSON.stringify(items.map((it, i) => (i === index ? { ...item, attempts: 1 } : it)));
      const saved = await prisma.message.updateMany({
        where,
        data: { quizItems: hinted },
      });
      if (saved.count === 0) return NOTHING;
      const hint = result.hint?.trim() || "Think about what the sentence is asking for.";
      return {
        ...say(`Not quite — hint: ${hint}`),
        undo: async () => {
          await prisma.message.updateMany({
            where: { id: pending.id, answered: false, quizItems: hinted },
            data: { quizItems: pending.quizItems },
          });
        },
      };
    }
    const firstTry = item.attempts !== 1;
    const rating = !result.correct ? Rating.Again : firstTry ? Rating.Good : Rating.Hard;
    if (card) {
      const next = review(card, rating, now);
      writes.push((tx) => tx.card.update({ where: { id: card.id }, data: next }));
      let logId: string | undefined;
      writes.push(async (tx) => {
        logId = (await tx.reviewLog.create({ data: reviewLogData(card, "review", rating, firstTry, next.due, now) })).id;
      });
      reverts.push(async (tx) => {
        const { due, stability, difficulty, reps, lapses, learningSteps, state, lastReview } = card;
        await tx.card.update({ where: { id: card.id }, data: { due, stability, difficulty, reps, lapses, learningSteps, state, lastReview } });
        if (logId) await tx.reviewLog.deleteMany({ where: { id: logId } });
      });
    }
    block = answerLines(result.correct, card?.word.term ?? item.term ?? item.answer, card ? card.word.transliteration : item.transliteration, item.answer);
  } else {
    const word = await prisma.word.findUnique({ where: { id: item.wordId } });
    if (!word) {
      block = [item.answer];
    } else if (item.type === "new") {
      // The guess is an attempt, not evidence of memory: reveal the word and rate nothing.
      const correct = await gradeGuess({ language: user.language, term: word.term, translation: word.translation, userReply: text });
      block = [correct ? `✅ ${word.translation}` : `It means: ${word.translation}`];
    } else {
      const result = await gradeSceneAnswer({
        language: user.language,
        scene: item.prompt,
        term: word.term,
        translation: word.translation,
        transliteration: word.transliteration,
        userReply: text,
        includeHint: false,
      });
      const rating = result.correct ? Rating.Good : Rating.Again;
      const blank = blankCard(user.id, word.id, now);
      // A recall minutes after the reveal says little: the first real review is the next day.
      const scheduled = review(blank, rating, now);
      const next = { ...scheduled, due: new Date(Math.min(scheduled.due.getTime(), now.getTime() + DAY_MS)) };
      writes.push(async (tx) => {
        const key = { userId_wordId: { userId: user.id, wordId: word.id } };
        if (await tx.card.findUnique({ where: key })) return;
        const card = await tx.card.create({ data: { userId: user.id, wordId: word.id, ...next } });
        await tx.reviewLog.create({ data: reviewLogData({ ...blank, id: card.id }, "recall", rating, true, next.due, now) });
        reverts.push(async (undoTx) => {
          await undoTx.reviewLog.deleteMany({ where: { cardId: card.id } });
          await undoTx.card.deleteMany({ where: { id: card.id } });
        });
      });
      block = answerLines(result.correct, word.term, word.transliteration, item.answer);
    }
  }

  const updated = items.map((it, i) => (i === index ? { ...item, done: true } : it));
  const updatedJson = JSON.stringify(updated);
  const nextItem = updated[index + 1];
  // Any graded reply keeps the day alive.
  const newStreak = nextStreak(user.streak, user.lastAnsweredAt, user.timezone, now);
  const finalized = await prisma.$transaction(async (tx) => {
    const saved = await tx.message.updateMany({ where, data: { quizItems: updatedJson, answered: !nextItem } });
    if (saved.count === 0) return false;
    for (const write of writes) await write(tx);
    await tx.user.update({ where: { id: user.id }, data: { streak: newStreak, lastAnsweredAt: now } });
    return true;
  });
  if (!finalized) return NOTHING;

  const nextLines = !nextItem
    ? [newStreak >= 2 ? `${newStreak}-day streak — see you tomorrow!` : "Done — see you tomorrow!"]
    : formatTurn(nextItem, nextItem.type === "new" ? await prisma.word.findUnique({ where: { id: nextItem.wordId } }) : null);
  const nextWord = nextItem ? await questionWord(nextItem) : null;
  const feedback = block.join("\n");
  const next = nextLines.join("\n");
  const whole = `${feedback}\n\n${next}`;
  return {
    text: whole,
    parts: nextWord ? [{ body: feedback, word: null }, { body: next, word: nextWord }] : [{ body: whole, word: null }],
    undo: () =>
      prisma.$transaction(async (tx) => {
        // Only while the lesson is still exactly as this reply left it.
        const reopened = await tx.message.updateMany({
          where: { id: pending.id, quizItems: updatedJson },
          data: { quizItems: pending.quizItems, answered: false },
        });
        if (reopened.count === 0) return;
        for (const revert of reverts) await revert(tx);
        await tx.user.update({ where: { id: user.id }, data: { streak: user.streak, lastAnsweredAt: user.lastAnsweredAt } });
      }),
  };
}

/**
 * The word a question is pictured with: a review or recall asks for the word, so
 * its picture is the prompt. A guess has none (it would give the meaning away).
 */
async function questionWord(item: QuizItem): Promise<Word | null> {
  if (item.type === "new") return null;
  if (item.type === "recall") return prisma.word.findUnique({ where: { id: item.wordId } });
  return (await prisma.card.findUnique({ where: { id: item.cardId }, include: { word: true } }))?.word ?? null;
}

function reviewLogData(card: Card, kind: "review" | "recall", rating: number, firstTry: boolean, due: Date, now: Date) {
  return {
    userId: card.userId,
    cardId: card.id,
    wordId: card.wordId,
    kind,
    rating,
    firstTry,
    stateBefore: card.state,
    stabilityBefore: card.stability,
    difficultyBefore: card.difficulty,
    elapsedDays: card.lastReview ? (now.getTime() - card.lastReview.getTime()) / DAY_MS : 0,
    scheduledDays: (due.getTime() - now.getTime()) / DAY_MS,
  };
}

/** The latest quiz the user hasn't answered yet, if any. */
export function findPendingQuiz(userId: string) {
  return prisma.message.findFirst({
    where: { userId, direction: "out", kind: "quiz", answered: false, quizItems: { not: null } },
    orderBy: { createdAt: "desc" },
  });
}

/** Parse persisted quiz items; entries from before `type` existed are reviews. */
export function parseQuizItems(raw: string): QuizItem[] {
  const parsed = JSON.parse(raw) as (QuizItem | Omit<ReviewQuizItem, "type">)[];
  return parsed.map((item) => ("type" in item ? item : { type: "review", ...item }));
}

/** Term (and transliteration) on their own lines — never mixed with Latin text. */
function termLines(word: Word): string[] {
  return word.transliteration ? [word.term, word.transliteration] : [word.term];
}

function blankCard(userId: string, wordId: string, now: Date): Card {
  return {
    id: "",
    userId,
    wordId,
    due: now,
    stability: 0,
    difficulty: 0,
    reps: 0,
    lapses: 0,
    learningSteps: 0,
    state: 0,
    lastReview: null,
    createdAt: now,
  };
}

/** Called hourly by cron: send due lessons and periodically re-optimize cadence. */
export async function runHourlyTick() {
  const users = await prisma.user.findMany({
    where: { verified: true, optedOut: false, placementDone: true },
  });
  const results: { userId: string; action: string }[] = [];

  for (const user of users) {
    try {
    const now = new Date();
    const { hour } = localParts(user.timezone, now);
    const todayStart = startOfLocalDayUtc(user.timezone, now);

    const sentToday = await prisma.message.findMany({
      where: {
        userId: user.id,
        direction: "out",
        kind: { in: ["quiz", "reminder"] },
        createdAt: { gte: todayStart },
      },
    });
    const quizzesToday = sentToday.filter((m) => m.kind === "quiz");
    const unanswered = quizzesToday.some((m) => !m.answered);

    if (hour === user.sendHour && sentToday.length === 0) {
      const canSendFreeForm =
        (await hasOpenServiceWindow(user.id, now)) ||
        (!process.env.WHATSAPP_REMINDER_TEMPLATE && Boolean(process.env.WHATSAPP_QUIZ_TEMPLATE));
      if (canSendFreeForm) {
        const sent = await sendLesson(user, { includeNewWords: true });
        if (sent) results.push({ userId: user.id, action: "morning" });
      } else {
        await sendDailyReminder({
          userId: user.id,
          to: user.phone,
          language: LANGUAGE_NAMES[user.language] ?? user.language,
        });
        results.push({ userId: user.id, action: "reminder" });
      }
    } else if (
      user.secondSendHour !== null &&
      hour === user.secondSendHour &&
      user.streak >= STREAK_TO_UNLOCK_SECOND_MESSAGE &&
      quizzesToday.length === 1 &&
      !unanswered && // never double-text on top of an unanswered quiz
      (await hasOpenServiceWindow(user.id, now))
    ) {
      const sent = await sendLesson(user, { includeNewWords: false });
      if (sent) results.push({ userId: user.id, action: "afternoon" });
    }

    // Weekly-ish cadence re-optimization, run during the user's morning hour.
    if (hour === user.sendHour) {
      const daysSinceSignup = Math.floor((now.getTime() - user.createdAt.getTime()) / (24 * 3600_000));
      if (daysSinceSignup > 0 && daysSinceSignup % 7 === 0) {
        const history = await prisma.message.findMany({
          where: { userId: user.id, createdAt: { gte: new Date(now.getTime() - 14 * 24 * 3600_000) } },
          orderBy: { createdAt: "asc" },
          select: { direction: true, kind: true, createdAt: true, answered: true },
        });
        const opt = await optimizeCadence({
          timezone: user.timezone,
          streak: user.streak,
          currentSendHour: user.sendHour,
          currentSecondSendHour: user.secondSendHour,
          history: history.map((h) => ({ ...h, createdAt: h.createdAt.toISOString() })),
          previousNotes: user.cadenceNotes,
        });
        await prisma.user.update({
          where: { id: user.id },
          data: {
            sendHour: opt.sendHour,
            secondSendHour: user.streak >= STREAK_TO_UNLOCK_SECOND_MESSAGE ? opt.secondSendHour : null,
            cadenceNotes: opt.notes,
          },
        });
        results.push({ userId: user.id, action: "cadence-optimized" });

        // Weekly word picker: LLM reviews performance and queues next week's items.
        try {
          await refreshWordQueue(user);
          results.push({ userId: user.id, action: "words-picked" });
        } catch (err) {
          console.error(`word picking failed for user ${user.id}`, err);
        }
      }
    }
    } catch (err) {
      console.error(`hourly tick failed for user ${user.id}`, err);
      results.push({ userId: user.id, action: "error" });
    }
  }
  return results;
}
