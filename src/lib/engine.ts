import type { Card, Prisma, User, Word } from "@prisma/client";
import { prisma } from "./db";
import { review, Rating } from "./fsrs";
import { generateSceneQuiz, generateSentence, gradeAnswers, gradeSceneAnswer, optimizeCadence, pickNextWords } from "./llm";
import { sendDailyReminder, sendTemplate, sendWhatsApp, templateParamText } from "./whatsapp";
import { LANGUAGE_NAMES, hasOverlappingGermanMeaning, hasOverlappingMandarinMeaning, isRtl } from "./words";

/** Free-recall review of an existing card: English prompt → produce the target word. */
export type ReviewQuizItem = {
  type: "review";
  cardId: string;
  prompt: string;
  reading?: string;
  answer: string;
  term?: string;
  translation?: string;
  transliteration?: string | null;
  attempts?: number;
  firstReply?: string;
};
/**
 * Guess-first introduction of an unseen word: the target word is shown and the
 * learner picks its English meaning from `options`. No card exists until graded.
 */
export type NewQuizItem = {
  type: "new";
  wordId: string;
  prompt: string;
  answer: string;
  options: string[];
  correctIndex: number;
};
export type QuizItem = ReviewQuizItem | NewQuizItem;

export const NEW_WORD_PAUSE_THRESHOLD = 4;
export const SERVICE_WINDOW_MS = 23.5 * 3600_000;
const OPTION_LETTERS = ["a", "b", "c"];
const CLOSING_LINE = "Reply with your answers (text or voice note).";
const STREAK_TO_UNLOCK_SECOND_MESSAGE = 4;

/** Skip new words when the due review backlog exceeds the pause threshold. */
export function shouldIncludeNewWords(includeNewWords: boolean, dueCount: number): boolean {
  return includeNewWords && dueCount <= NEW_WORD_PAUSE_THRESHOLD;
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

/** Small deterministic PRNG (mulberry32) seeded from a string. */
function seededRandom(seed: string) {
  let h = 1779033703 ^ seed.length;
  for (let i = 0; i < seed.length; i++) {
    h = Math.imul(h ^ seed.charCodeAt(i), 3432918353);
    h = (h << 13) | (h >>> 19);
  }
  let a = h >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Build the a/b/c meanings for a guess-first item: the real translation plus two
 * distractors from the same language (same `kind` when enough exist), chosen and
 * shuffled deterministically per word so re-sends show the same options.
 */
export function buildOptions(word: Word, pool: Word[]): { options: string[]; correctIndex: number } {
  const rand = seededRandom(word.id);
  const meanings = new Set(splitMeanings(word.translation));
  const overlapsMeaning = (a: string, b: string) =>
    (word.language === "zh" && hasOverlappingMandarinMeaning(a, b)) ||
    (word.language === "de" && hasOverlappingGermanMeaning(a, b));
  const others = pool.filter((w) => w.id !== word.id && !overlapsMeaning(word.term, w.term) && !splitMeanings(w.translation).some((m) => meanings.has(m)));
  const sameKind = others.filter((w) => w.kind === word.kind);
  const candidates = [...(sameKind.length >= 2 ? sameKind : others)].sort((a, b) => a.rank - b.rank);

  const distractors: string[] = [];
  const distractorTerms: string[] = [];
  while (distractors.length < 2 && candidates.length > 0) {
    const [picked] = candidates.splice(Math.floor(rand() * candidates.length), 1);
    const pickedMeanings = splitMeanings(picked.translation);
    if (pickedMeanings.some((m) => meanings.has(m)) || distractorTerms.some((term) => overlapsMeaning(term, picked.term))) continue;
    distractors.push(picked.translation);
    distractorTerms.push(picked.term);
    pickedMeanings.forEach((m) => meanings.add(m));
  }

  const options = [word.translation, ...distractors];
  for (let i = options.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [options[i], options[j]] = [options[j], options[i]];
  }
  return { options, correctIndex: options.indexOf(word.translation) };
}

/** "hello / peace" → ["hello", "peace"], lowercased. */
function splitMeanings(translation: string): string[] {
  return translation.split(" / ").map((m) => m.trim().toLowerCase());
}

/** Render the outbound quiz body: optional streak, scene and/or numbered questions, closing line. */
export function formatQuiz(
  items: QuizItem[],
  words: Map<string, Word>,
  streak: number,
  pausedDueCount?: number
): string {
  const lines: string[] = [];
  if (streak >= 2) lines.push(`🔥 ${streak}-day streak`, "");
  items.forEach((item, i) => {
    if (item.type === "review") {
      if (item.attempts === undefined) {
        lines.push(`${i + 1}. ${item.prompt}`);
      } else {
        lines.push(item.prompt);
        if (item.reading) lines.push(item.reading);
        lines.push("Reply with just the missing word or phrase.");
        if (items.length > 1) lines.push("To answer the optional choices below, include their numbers.", "");
      }
      return;
    }
    const word = words.get(item.wordId);
    // One field per line: mixing RTL script with Latin text on a single line
    // scrambles the visual order in WhatsApp.
    lines.push(`${i + 1}. New — guess the meaning:`);
    if (word) {
      lines.push(word.term);
      if (word.transliteration) lines.push(word.transliteration);
    }
    lines.push(item.options.map((o, j) => `${OPTION_LETTERS[j]}) ${o}`).join("  "));
  });
  if (pausedDueCount !== undefined) {
    lines.push("", `(New words paused today to clear ${pausedDueCount} due reviews.)`);
  }
  lines.push("", CLOSING_LINE);
  return lines.join("\n");
}

/**
 * Deliver the quiz. Free-form text by default; when WHATSAPP_QUIZ_TEMPLATE names
 * an approved UTILITY template with a single {{1}} body variable, send through it
 * instead so the message is deliverable outside the 24h customer-service window
 * (template parameters can't contain newlines, so the quiz is flattened to one line).
 */
async function sendQuiz(params: {
  userId: string;
  to: string;
  body: string;
  quizText: string;
  quizItems: QuizItem[];
}) {
  const { quizText, ...rest } = params;
  const template = process.env.WHATSAPP_QUIZ_TEMPLATE;
  if (!template) return sendWhatsApp({ ...rest, kind: "quiz" });
  return sendTemplate(
    params.to,
    template,
    process.env.WHATSAPP_QUIZ_TEMPLATE_LANG ?? "en",
    [{ type: "body", parameters: [{ type: "text", text: templateParamText(quizText) }] }],
    { userId: params.userId, kind: "quiz", body: params.body, quizItems: params.quizItems }
  );
}

/**
 * Build and send the morning (or afternoon) quiz for a user. Quiz-only: due cards
 * use a single free-recall scene, unseen words are guess-first multiple choice. The
 * study material is the feedback the learner gets after replying.
 */
export async function sendLesson(user: User, opts: { includeNewWords: boolean }) {
  const now = new Date();
  const dueWhere = { userId: user.id, state: { not: 0 }, due: { lte: now } };
  const [dueCard, totalDueCount] = await Promise.all([
    prisma.card.findFirst({
      where: dueWhere,
      orderBy: { due: "asc" },
      include: { word: true },
    }),
    prisma.card.count({ where: dueWhere }),
  ]);

  const quizItems: QuizItem[] = [];
  if (dueCard) {
    const { term, translation, transliteration, kind } = dueCard.word;
    const { scene, sentence, reading } = await generateSceneQuiz({
      language: user.language,
      term,
      translation,
      transliteration,
      kind,
      level: user.level,
    });
    quizItems.push({
      type: "review",
      cardId: dueCard.id,
      prompt: `${scene}\n${sentence}`,
      reading,
      answer: transliteration ? `${term} (${transliteration})` : term,
      term,
      translation,
      transliteration,
      attempts: 0,
    });
  }

  const includeNew = shouldIncludeNewWords(opts.includeNewWords, totalDueCount);
  const newWords = includeNew ? await selectNewWords(user) : [];
  if (newWords.length > 0) {
    const pool = await prisma.word.findMany({ where: { language: user.language } });
    for (const w of newWords) {
      const { options, correctIndex } = buildOptions(w, pool);
      quizItems.push({
        type: "new",
        wordId: w.id,
        prompt: w.transliteration ? `Meaning of ${w.term} (${w.transliteration})?` : `Meaning of ${w.term}?`,
        answer: w.translation,
        options,
        correctIndex,
      });
    }
  }

  if (quizItems.length === 0) return null;

  const pausedDueCount = opts.includeNewWords && !includeNew ? totalDueCount : undefined;
  const body = formatQuiz(quizItems, new Map(newWords.map((w) => [w.id, w])), user.streak, pausedDueCount);
  const message = await sendQuiz({
    userId: user.id,
    to: user.phone,
    body,
    // The template's fixed text already says how to reply.
    quizText: body.slice(0, body.lastIndexOf(`\n\n${CLOSING_LINE}`)),
    quizItems,
  });

  // New words get no Card until the reply is graded (see handleReply), so an
  // unanswered quiz doesn't consume words the learner never engaged with.
  return message;
}

/** Pick today's new items: prefer the weekly LLM-chosen queue, fall back to frequency order. */
async function selectNewWords(user: User) {
  const seen = await prisma.card.findMany({ where: { userId: user.id }, select: { wordId: true } });
  const seenIds = new Set(seen.map((s) => s.wordId));

  const queue: string[] = user.wordQueue ? JSON.parse(user.wordQueue) : [];
  const queuedUnseen = queue.filter((id) => !seenIds.has(id));
  if (queuedUnseen.length > 0) {
    const words = await prisma.word.findMany({ where: { id: { in: queuedUnseen.slice(0, user.newWordsPerDay) } } });
    // Preserve queue order.
    return queuedUnseen
      .slice(0, user.newWordsPerDay)
      .map((id) => words.find((w) => w.id === id))
      .filter((w): w is NonNullable<typeof w> => Boolean(w));
  }

  return prisma.word.findMany({
    where: { language: user.language, id: { notIn: [...seenIds] } },
    orderBy: { rank: "asc" },
    take: user.newWordsPerDay,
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
  /** Feedback text to send back. */
  text: string;
  /** Words revealed for the first time in this reply (guess-first items); illustrate these after the text. */
  revealedWords: Word[];
};

type SceneGrade = {
  correct: boolean;
  feedback: string;
  rating: Rating.Good | Rating.Hard | Rating.Again;
  where: Prisma.MessageWhereInput;
};

/**
 * Handle an inbound reply (already persisted by the webhook): launch a reminded
 * lesson, or grade a pending quiz and update FSRS + streak.
 * Returns empty `text` when another delivery already claimed the item or when a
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
    return { text: "No quiz pending — your next words arrive tomorrow morning. 📚", revealedWords: [] };
  }

  const items = pending.quizItems === null ? [] : parseQuizItems(pending.quizItems);
  const [first] = items;
  const where = { id: pending.id, answered: false, quizItems: pending.quizItems };
  if (first?.type === "review" && first.attempts !== undefined) {
    const card = await prisma.card.findUnique({ where: { id: first.cardId }, include: { word: true } });
    const firstTry = first.attempts === 0;
    const result = await gradeSceneAnswer({
      language: user.language,
      scene: first.prompt,
      term: card?.word.term ?? first.term ?? first.answer,
      translation: card?.word.translation ?? first.translation ?? "",
      transliteration: card ? card.word.transliteration : first.transliteration,
      userReply: text,
      includeHint: firstTry,
    });
    if (!result.correct && firstTry) {
      const saved = await prisma.message.updateMany({
        where,
        data: { quizItems: JSON.stringify([{ ...first, attempts: 1, firstReply: items.length > 1 ? text : undefined }, ...items.slice(1)]) },
      });
      if (saved.count === 0) return { text: "", revealedWords: [] };
      const hint = result.hint?.trim() || "Think about what the sentence is asking for.";
      return { text: `Not quite — hint: ${hint}\nGive the missing word or phrase one more try!`, revealedWords: [] };
    }
    return gradePending(user, items, first.firstReply ?? text, {
      correct: result.correct,
      feedback: result.feedback.trim() || (result.correct ? "Correct!" : "Not quite."),
      rating: !result.correct ? Rating.Again : firstTry ? Rating.Good : Rating.Hard,
      where,
    });
  }

  // Atomically claim the reminder or legacy quiz so concurrent deliveries handle it once.
  const claimed = await prisma.message.updateMany({
    where,
    data: { answered: true },
  });
  if (claimed.count === 0) return { text: "", revealedWords: [] };

  try {
    if (pending.kind === "reminder") {
      // Mark any older unanswered quizzes as answered so the learner's next reply
      // grades the fresh lesson we're about to send (their due cards stay due in FSRS).
      await prisma.message.updateMany({
        where: { userId: user.id, direction: "out", kind: "quiz", answered: false },
        data: { answered: true },
      });
      const sent = await sendLesson(user, { includeNewWords: true });
      return {
        text: sent ? "" : "You're all caught up — no words due right now. 📚",
        revealedWords: [],
      };
    }
    return await gradePending(user, items, text);
  } catch (err) {
    // Release the claim so a webhook retry can handle it.
    await prisma.message
      .update({ where: { id: pending.id }, data: { answered: false } })
      .catch((e) => console.error("failed to release pending claim", e));
    throw err;
  }
}

async function gradePending(
  user: User,
  items: QuizItem[],
  text: string,
  scene?: SceneGrade,
): Promise<ReplyResult> {
  const graded = items.length > 0 && (!scene || items.length > 1) ? await gradeAnswers(user.language, items, text) : [];
  if (scene) graded[0] = scene;
  const now = new Date();
  const rtl = isRtl(user.language);

  // One block per item, one field per line (RTL script never shares a line with Latin text).
  const blocks: string[][] = [];
  const revealedWords: Word[] = [];
  const writes: ((tx: Prisma.TransactionClient) => Promise<unknown>)[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const { correct, feedback } = graded[i];
    const sceneResult = i === 0 ? scene : undefined;
    const rating = sceneResult?.rating ?? (correct ? Rating.Good : Rating.Again);
    const mark = `${i + 1}. ${correct ? "✓" : "✗"}`;

    if (item.type === "review") {
      const card = await prisma.card.findUnique({ where: { id: item.cardId }, include: { word: true } });
      if (card) writes.push((tx) => tx.card.update({ where: { id: card.id }, data: review(card, rating, now) }));
      const word = card?.word;
      if (sceneResult) {
        const sceneMark = `${correct ? "✓" : "✗"} ${feedback}`;
        const term = word?.term ?? item.term ?? item.answer;
        const transliteration = word ? word.transliteration : item.transliteration;
        blocks.push(rtl ? [sceneMark, term, ...(transliteration ? [transliteration] : [])] : [`${sceneMark} ${item.answer}`]);
      } else if (!word) blocks.push(correct ? [`${mark} ${item.answer}`] : [`${mark} ${feedback}`, item.answer]);
      else if (correct) blocks.push(headLines(mark, word, rtl));
      else blocks.push([`${mark} ${feedback}`, ...termLines(word)]);
      continue;
    }

    // Guess-first item: the reveal is the lesson. Create the card now (Good if
    // guessed right, Again if not) so it comes back as a free-recall review.
    const word = await prisma.word.findUnique({ where: { id: item.wordId } });
    if (!word) {
      blocks.push([`${mark} ${item.answer}`]);
      continue;
    }
    writes.push((tx) => tx.card.upsert({
      where: { userId_wordId: { userId: user.id, wordId: word.id } },
      create: { userId: user.id, wordId: word.id, ...review(blankCard(user.id, word.id, now), rating, now) },
      update: {},
    }));
    blocks.push([...headLines(mark, word, rtl), `= ${word.translation}`, ...(await exampleLines(user.language, word))]);
    revealedWords.push(word);
  }

  // Streak: increment once per local day.
  const todayStart = startOfLocalDayUtc(user.timezone, now);
  const answeredToday = user.lastAnsweredAt && user.lastAnsweredAt >= todayStart;
  const yesterdayStart = new Date(todayStart.getTime() - 24 * 3600_000);
  const answeredYesterday = user.lastAnsweredAt && user.lastAnsweredAt >= yesterdayStart && user.lastAnsweredAt < todayStart;
  const newStreak = answeredToday ? user.streak : answeredYesterday ? user.streak + 1 : 1;
  writes.push((tx) => tx.user.update({
    where: { id: user.id },
    data: { streak: newStreak, lastAnsweredAt: now },
  }));
  const finalized = await prisma.$transaction(async (tx) => {
    if (scene) {
      const saved = await tx.message.updateMany({ where: scene.where, data: { answered: true } });
      if (saved.count === 0) return false;
    }
    for (const write of writes) await write(tx);
    return true;
  });
  if (!finalized) return { text: "", revealedWords: [] };

  const correctCount = graded.filter((g) => g.correct).length;
  const summary =
    items.length > 0
      ? `${correctCount}/${items.length}${correctCount === items.length ? " 🎉" : ""}`
      : "Got it!";
  const multiLine = blocks.some((b) => b.length > 1);
  return {
    text: [...(scene && items.length === 1 ? [] : [summary]), ...blocks.map((b) => b.join("\n"))].join(multiLine ? "\n\n" : "\n"),
    revealedWords,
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

/** `1. ✓ gracias` when the term is plain Latin script; otherwise mark, term and transliteration on separate lines. */
function headLines(mark: string, word: Word, rtl: boolean): string[] {
  return rtl || word.transliteration ? [mark, ...termLines(word)] : [`${mark} ${word.term}`];
}

/** Example sentence + English for the reveal; omitted (not fatal) if generation fails. */
async function exampleLines(language: string, word: Word): Promise<string[]> {
  try {
    const { sentence, sentence_en, reading } = await generateSentence(language, word.term, word.translation);
    return reading ? [sentence, reading, sentence_en] : [sentence, sentence_en];
  } catch (err) {
    console.error("generateSentence failed", { language, term: word.term, err });
    return [];
  }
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
