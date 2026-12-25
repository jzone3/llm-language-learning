// Lesson chat: turn budget by streak, due reviews first, guess → recall for new words,
// review log, forgiving streak. OpenAI and WhatsApp are stubbed; needs a local seeded database.
// Run: npx tsx --env-file=.env --test scripts/test-lesson-turns.ts
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { test } from "node:test";

const DAY = 24 * 3600_000;

// Set before anything imports the OpenAI client, which reads these (and fetch) when it is created.
process.env.OPENAI_API_KEY = "stub";
process.env.OPENAI_BASE_URL = "https://openai.test/v1";
process.env.WHATSAPP_GRAPH_BASE = "https://whatsapp.test";
process.env.WHATSAPP_ACCESS_TOKEN = "stub";
process.env.WHATSAPP_PHONE_NUMBER_ID = "123";
delete process.env.WHATSAPP_QUIZ_TEMPLATE;

const whatsappSends: { to: string; type: string }[] = [];
let whatsappFails = false;

// The stub grader marks a reply correct when it is exactly the target term.
globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const request = new Request(input, init);
  if (new URL(request.url).hostname === "whatsapp.test") {
    whatsappSends.push(await request.clone().json());
    if (whatsappFails) return Response.json({ error: { code: 132001 } }, { status: 404 });
  }
  if (new URL(request.url).hostname === "whatsapp.test") return Response.json({ messages: [{ id: `wamid.turns.${randomInt(1e9)}` }] });
  const { messages } = await request.json();
  const user: string = messages[1].content;
  let output: object;
  if (user.startsWith("Word:")) output = { sentence: "Una frase.", sentence_en: "A sentence." };
  else {
    const payload = JSON.parse(user);
    if ("includeHint" in payload) {
      const correct = payload.userReply === payload.term;
      output = { correct, feedback: correct ? "Correct!" : "Not quite.", hint: "starts with the same letter" };
    } else if ("userReply" in payload) output = { correct: false };
    else output = { scene: `Scene for ${payload.term}.`, sentence: "Digo ___." };
  }
  return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });
};

test("turns: two by default, one more per five days of streak, at most four", async () => {
  const { lessonTurns } = await import("../src/lib/engine");
  assert.deepEqual([0, 1, 4, 5, 9, 10, 14, 15, 60].map(lessonTurns), [2, 2, 2, 3, 3, 4, 4, 4, 4]);
});

test("streak survives one missed day, not two", async () => {
  const { nextStreak } = await import("../src/lib/engine");
  const now = new Date("2026-03-10T15:00:00Z");
  const ago = (days: number) => new Date(now.getTime() - days * DAY);
  assert.equal(nextStreak(0, null, "UTC", now), 1);
  assert.equal(nextStreak(6, new Date("2026-03-10T01:00:00Z"), "UTC", now), 6, "second reply the same day");
  assert.equal(nextStreak(6, ago(1), "UTC", now), 7, "yesterday");
  assert.equal(nextStreak(6, ago(2), "UTC", now), 7, "one missed day is forgiven");
  assert.equal(nextStreak(6, ago(3), "UTC", now), 1, "two missed days reset");
});

test("a lesson is a chat of one-word turns", async (t) => {
  const database = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(database.hostname), "Use a local test database.");

  const { prisma } = await import("../src/lib/db");
  const { handleReply, parseQuizItems, sendLesson } = await import("../src/lib/engine");
  t.after(() => prisma.$disconnect());
  const words = await prisma.word.findMany({ where: { language: "es" }, orderBy: { rank: "asc" }, take: 8 });
  const past = new Date(Date.now() - 2 * DAY);

  async function learner(streak: number, dueCount: number) {
    const user = await prisma.user.create({
      data: {
        phone: `+1555${randomInt(1_000_000, 10_000_000)}`, language: "es", verified: true, placementDone: true,
        wantsImages: false, timezone: "UTC", streak, lastAnsweredAt: streak ? new Date(Date.now() - DAY) : null,
      },
    });
    t.after(async () => {
      await prisma.message.deleteMany({ where: { userId: user.id } });
      await prisma.card.deleteMany({ where: { userId: user.id } });
      await prisma.user.delete({ where: { id: user.id } });
    });
    for (let i = 0; i < dueCount; i++) {
      await prisma.card.create({
        data: { userId: user.id, wordId: words[i].id, state: 2, reps: 2, stability: 2, difficulty: 5, due: new Date(past.getTime() + i * 1000), lastReview: past },
      });
    }
    return user;
  }
  const plan = async (streak: number, dueCount: number, includeNewWords = true) => {
    const user = await learner(streak, dueCount);
    const quiz = await sendLesson(user, { includeNewWords });
    return { user, quiz, kinds: quiz?.quizItems ? parseQuizItems(quiz.quizItems).map((item) => item.type) : [] };
  };

  await t.test("due reviews come first and new words fill the rest", async () => {
    assert.deepEqual((await plan(0, 0)).kinds, ["new", "new", "recall", "recall"]);
    assert.deepEqual((await plan(0, 1)).kinds, ["new", "review", "recall"], "a lone new word is recalled after a review");
    assert.deepEqual((await plan(0, 5)).kinds, ["review", "review"]);
    assert.deepEqual((await plan(5, 5)).kinds, ["review", "review", "review"]);
    assert.deepEqual((await plan(12, 2)).kinds, ["review", "review", "new", "new", "recall", "recall"]);
    assert.deepEqual((await plan(12, 8)).kinds, ["review", "review", "review", "review"]);
    assert.deepEqual((await plan(0, 1, false)).kinds, ["review"], "the afternoon message adds no new words");
    assert.equal((await plan(0, 0, false)).quiz, null);
  });

  await t.test("each reply gets feedback plus the next question", async () => {
    const { user, quiz } = await plan(0, 1);
    const [newWord, dueWord] = [words[1], words[0]];
    assert.equal(quiz?.body, `Guess the meaning:\n${newWord.term}`);

    // The guess is not rated: no card, no log, and the streak still counts the reply.
    const reveal = await handleReply(user, "banana");
    assert.equal(reveal.text, [
      `It means: ${newWord.translation}`, "", `Scene for ${dueWord.term}.`, "Digo ___.",
    ].join("\n"));
    // The reveal is plain text; the review question that follows is its word's picture.
    assert.deepEqual(reveal.parts.map(({ body, word }) => [body, word?.id]), [
      [`It means: ${newWord.translation}`, undefined],
      [`Scene for ${dueWord.term}.\nDigo ___.`, dueWord.id],
    ]);
    assert.equal(await prisma.card.count({ where: { userId: user.id } }), 1);
    assert.equal(await prisma.reviewLog.count({ where: { userId: user.id } }), 0);

    // A wrong review gets a hint and a second try without moving on.
    const hint = await handleReply(user, "nope");
    assert.match(hint.text, /^Not quite — hint: starts with the same letter/);
    const review = await handleReply(user, dueWord.term);
    assert.equal(review.text, `✅\n\nAnd how do you say "${newWord.translation}"?`);
    assert.equal((await prisma.message.findUniqueOrThrow({ where: { id: quiz!.id } })).answered, false);

    const recall = await handleReply(user, "nope");
    assert.equal(recall.text, `❌ It's: ${newWord.term}\n\nDone — see you tomorrow!`);
    assert.equal((await prisma.message.findUniqueOrThrow({ where: { id: quiz!.id } })).answered, true);

    const logs = await prisma.reviewLog.findMany({ where: { userId: user.id }, orderBy: { createdAt: "asc" } });
    assert.deepEqual(logs.map(({ kind, rating, firstTry, stateBefore }) => ({ kind, rating, firstTry, stateBefore })), [
      { kind: "review", rating: 2, firstTry: false, stateBefore: 2 },
      { kind: "recall", rating: 1, firstTry: true, stateBefore: 0 },
    ]);
    assert.ok(Math.abs(logs[0].elapsedDays - 2) < 0.01);
    assert.equal(logs[0].stabilityBefore, 2);
    // A new word's first review is the next day, whether or not the recall landed.
    assert.ok(Math.abs(logs[1].scheduledDays - 1) < 0.01);
    assert.equal((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).streak, 1);
    assert.match((await handleReply(user, "hola")).text, /No quiz pending/);
  });

  await t.test("a review question is sent as its word's picture", async () => {
    const [first, second] = words;
    // A stored picture, so nothing has to be drawn (a bundled one wins over it).
    const stored = "https://blob.test/word-images/sketch-v2/stored.jpg";
    for (const word of [first, second]) {
      if (word.imageUrl) continue;
      await prisma.word.update({ where: { id: word.id }, data: { imageUrl: stored } });
      t.after(() => prisma.word.update({ where: { id: word.id }, data: { imageUrl: null } }));
    }
    const user = await prisma.user.update({ where: { id: (await learner(0, 2)).id }, data: { wantsImages: true } });

    const quiz = await sendLesson(user, { includeNewWords: false });
    assert.equal(quiz?.body, `Scene for ${first.term}.\nDigo ___.`);
    assert.match(quiz?.mediaUrl ?? "", /\/word-images\/sketch-v2\//, "the question is the picture's caption");

    const next = await handleReply(user, first.term);
    assert.deepEqual(next.parts.map(({ body, word }) => [body, word?.id]), [
      ["✅", undefined],
      [`Scene for ${second.term}.\nDigo ___.`, second.id],
    ]);
    const last = await handleReply(user, second.term);
    assert.deepEqual(last.parts, [{ body: "✅\n\nDone — see you tomorrow!", word: null }], "no picture, one message");
  });

  await t.test("a recalled new word comes back the next day", async () => {
    const { user } = await plan(0, 0);
    await handleReply(user, "x");
    await handleReply(user, "x");
    await handleReply(user, words[0].term);
    const done = await handleReply(user, words[1].term);
    assert.match(done.text, /^✅\n\n(Done|\d+-day streak) — see you tomorrow!$/);
    const logs = await prisma.reviewLog.findMany({ where: { userId: user.id } });
    assert.deepEqual(logs.map(({ kind, rating }) => ({ kind, rating })), [{ kind: "recall", rating: 3 }, { kind: "recall", rating: 3 }]);
    for (const log of logs) assert.ok(Math.abs(log.scheduledDays - 1) < 0.01, `scheduled ${log.scheduledDays}d`);
  });

  await t.test("a reply whose feedback Meta refuses leaves the turn open", async () => {
    const { POST } = await import("../src/app/api/whatsapp/webhook/route");
    const inbound = async (phone: string, body: string) => {
      const message = { from: phone.slice(1), id: `wamid.in.${randomInt(1e9)}`, type: "text", text: { body } };
      const request = new Request("http://localhost/api/whatsapp/webhook", {
        method: "POST",
        body: JSON.stringify({ entry: [{ changes: [{ value: { messages: [message] } }] }] }),
      });
      assert.equal((await POST(request as never)).status, 200);
    };
    const state = async (userId: string, quizId: string) => {
      const quiz = await prisma.message.findUniqueOrThrow({ where: { id: quizId } });
      const cards = await prisma.card.findMany({ where: { userId }, orderBy: { id: "asc" } });
      const { streak, lastAnsweredAt } = await prisma.user.findUniqueOrThrow({ where: { id: userId } });
      return {
        quizItems: quiz.quizItems, answered: quiz.answered, streak, lastAnsweredAt,
        cards: cards.map(({ wordId, due, stability, reps, state, lastReview }) => ({ wordId, due, stability, reps, state, lastReview })),
        logs: await prisma.reviewLog.count({ where: { userId } }),
        out: await prisma.message.count({ where: { userId, direction: "out" } }),
      };
    };

    // A graded review (card, review log, streak) and the hint before it are both put back.
    const { user, quiz } = await plan(3, 2);
    const before = await state(user.id, quiz!.id);
    whatsappFails = true;
    try {
      await inbound(user.phone, "nope");
      assert.deepEqual(await state(user.id, quiz!.id), before, "the undelivered hint does not use up the first try");
      await inbound(user.phone, words[0].term);
      assert.deepEqual(await state(user.id, quiz!.id), before, "the undelivered grade is rolled back");
    } finally {
      whatsappFails = false;
    }
    // Once sends work, answering again is graded against the same question.
    await inbound(user.phone, words[0].term);
    const after = await state(user.id, quiz!.id);
    assert.equal(parseQuizItems(after.quizItems!)[0].done, true);
    assert.equal(after.logs, 1);
    assert.equal(after.streak, 4);
    const sent = await prisma.message.findMany({ where: { userId: user.id, direction: "out" }, orderBy: { createdAt: "asc" } });
    assert.match(sent.at(-1)!.body, /^✅\n\nScene for /);

    // The first recall of a new word creates its card; that is undone too.
    const fresh = await plan(0, 0);
    await handleReply(fresh.user, "x");
    await handleReply(fresh.user, "x");
    const midway = await state(fresh.user.id, fresh.quiz!.id);
    const recall = await handleReply(await prisma.user.findUniqueOrThrow({ where: { id: fresh.user.id } }), words[0].term);
    assert.equal((await state(fresh.user.id, fresh.quiz!.id)).cards.length, 1);
    await recall.undo?.();
    assert.deepEqual(await state(fresh.user.id, fresh.quiz!.id), midway);
  });

  await t.test("confirming a signup again sends a lesson right away", async () => {
    const { POST } = await import("../src/app/api/verify/route");
    const confirm = async (phone: string) => {
      await prisma.user.update({ where: { phone }, data: { verifyCode: "123456", verifyExpiresAt: new Date(Date.now() + 60_000) } });
      const request = new Request("http://localhost/api/verify", { method: "POST", body: JSON.stringify({ phone, code: "123456" }) });
      return (await POST(request as never)).json();
    };
    const sendsTo = (phone: string) => whatsappSends.filter((send) => send.to === phone.slice(1));

    // An unanswered quiz from an earlier day is closed, and the reply grades the new lesson.
    const { user, quiz: stale } = await plan(0, 1);
    const result = await confirm(user.phone);
    assert.equal(result.placementDone, true);
    assert.equal(result.lessonSent, true);
    assert.equal(sendsTo(user.phone).length, 2, "the stale quiz, then the new lesson");
    assert.equal((await prisma.message.findUniqueOrThrow({ where: { id: stale!.id } })).answered, true);
    const pending = await prisma.message.findMany({ where: { userId: user.id, kind: "quiz", answered: false } });
    assert.equal(pending.length, 1);
    assert.match((await handleReply(user, "banana")).text, /^It means: /);

    // A failed send is reported, not thrown, so the page can say so.
    const unreachable = await plan(0, 1);
    whatsappFails = true;
    try {
      assert.equal((await confirm(unreachable.user.phone)).lessonSent, false);
    } finally {
      whatsappFails = false;
    }
    assert.equal((await prisma.message.findUniqueOrThrow({ where: { id: unreachable.quiz!.id } })).answered, false, "the pending quiz survives a failed send");

    // A learner who isn't placed yet gets the lesson after placement, not here.
    const fresh = await prisma.user.update({ where: { id: (await learner(0, 0)).id }, data: { placementDone: false } });
    const unplaced = await confirm(fresh.phone);
    assert.equal(unplaced.placementDone, false);
    assert.equal(unplaced.lessonSent, undefined);
    assert.equal(sendsTo(fresh.phone).length, 0);
  });

  await t.test("the quiz template is only used outside the 24h window", async () => {
    process.env.WHATSAPP_QUIZ_TEMPLATE = "vocabtext_daily_quiz";
    t.after(() => { delete process.env.WHATSAPP_QUIZ_TEMPLATE; });
    const last = (phone: string) => whatsappSends.filter((send) => send.to === phone.slice(1)).at(-1)?.type;

    const closed = await learner(0, 1);
    await sendLesson(closed, { includeNewWords: false });
    assert.equal(last(closed.phone), "template");

    const open = await learner(0, 1);
    await prisma.message.create({ data: { userId: open.id, direction: "in", kind: "reply", body: "hi" } });
    await sendLesson(open, { includeNewWords: false });
    assert.equal(last(open.phone), "text");
  });
});
