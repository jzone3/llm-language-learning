// Smoke test with seeded local Postgres: npx tsx --env-file=.env scripts/test-french-curriculum.ts
import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { NextRequest } from "next/server";
import { WORD_LISTS } from "../src/lib/words";

async function main() {
  const database = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(database.hostname), "Use a local test database");
  process.env.OPENAI_API_KEY = "stub";
  process.env.OPENAI_BASE_URL = "https://openai.test/v1";
  process.env.WHATSAPP_GRAPH_BASE = "https://whatsapp.test";

  const requests: { system: string; user: string }[] = [];
  const sent: string[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.hostname === "whatsapp.test") {
      const payload = await request.json();
      sent.push(payload.text?.body ?? payload.template?.components?.[0]?.parameters?.[0]?.text);
      return Response.json({ messages: [{ id: "wamid.french-test" }] });
    }
    assert.equal(url.href, "https://openai.test/v1/chat/completions");
    const { messages } = await request.json();
    const system = messages[0].content;
    const user = messages[1].content;
    requests.push({ system, user });
    const result = user.startsWith("Word:")
      ? { sentence: "S'il vous plaît, attendez ici.", sentence_en: "Please wait here." }
      : "includeHint" in JSON.parse(user)
        ? { correct: true, feedback: "Correct!" }
        : { results: [{ answer: JSON.parse(user).learner_reply, correct: true, feedback: "✓" }] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
  };

  const { prisma } = await import("../src/lib/db");
  const { POST: startPlacement } = await import("../src/app/api/placement/start/route");
  const { POST: submitPlacement } = await import("../src/app/api/placement/submit/route");
  const { findPendingQuiz, handleReply, parseQuizItems } = await import("../src/lib/engine");
  const { generateSentence, gradeSceneAnswer } = await import("../src/lib/llm");
  let userId: string | undefined;
  try {
    const words = await prisma.word.findMany({ where: { language: "fr" }, orderBy: { rank: "asc" } });
    assert.deepEqual(words.map(({ term, translation, kind }) => ({ term, translation, kind })),
      WORD_LISTS.fr.map(({ term, translation, kind }) => ({ term, translation, kind: kind ?? "word" })));
    assert.equal(new Set(words.map(({ term }) => term)).size, words.length);
    const please = words.find(({ term }) => term === "s'il vous plaît");
    assert.ok(please);
    assert.equal(please.kind, "phrase");
    assert.equal(please.translation, "please (formal or plural)");
    const phone = `+1555${randomInt(1_000_000, 10_000_000)}`;
    const token = "french-smoke";
    const user = await prisma.user.create({
      data: { phone, language: "fr", verified: true, placementToken: token, wordQueue: JSON.stringify([please.id]), newWordsPerDay: 1 },
    });
    userId = user.id;
    const request = (path: string, body: object) => new NextRequest(`http://localhost/api/placement/${path}`, {
      method: "POST", body: JSON.stringify({ phone, token, ...body }),
    });
    const started = await startPlacement(request("start", {}));
    assert.equal(started.status, 200);
    const { items } = await started.json();
    assert.equal(items.length, 10);
    assert.equal(items[0].term, "bonjour");
    assert.ok(items[0].options.includes("hello / good morning"));
    const submitted = await submitPlacement(request("submit", { answers: [{ wordId: items[0].wordId, response: "hello / good morning" }] }));
    assert.equal(submitted.status, 200);
    const { knownCount, firstLessonSent } = await submitted.json();
    assert.equal(knownCount, 1);
    assert.equal(firstLessonSent, true);
    assert.ok(sent.some((body) => body.includes("s'il vous plaît") && !body.includes("please (formal or plural)")));

    const pending = await findPendingQuiz(user.id);
    assert.ok(pending?.quizItems);
    const [item] = parseQuizItems(pending.quizItems);
    assert.ok(item.type === "new");
    assert.deepEqual(await generateSentence("fr", please.term, please.translation), { sentence: "S'il vous plaît, attendez ici.", sentence_en: "Please wait here." });
    const reply = await handleReply(user, "please");
    assert.match(reply.text, /please \(formal or plural\)/);
    assert.match(reply.text, /And how do you say "please \(formal or plural\)"\?$/);
    assert.equal(await prisma.card.count({ where: { userId, wordId: please.id } }), 0, "the guess is not rated");
    const recall = await handleReply(user, "s'il vous plaît");
    assert.match(recall.text, /^✅ Correct!\n\n👋 Done — see you tomorrow!$/);
    assert.equal(await prisma.card.count({ where: { userId, wordId: please.id } }), 1);
    assert.equal(await prisma.reviewLog.count({ where: { userId, kind: "recall", rating: 3 } }), 1);
    assert.match(requests[0].system, /idiomatic everyday French.*glossed senses.*register/);

    const review = { prompt: '"friend" in French?', answer: "ami" };
    await gradeSceneAnswer({ language: "fr", scene: review.prompt, term: review.answer, translation: "friend", userReply: "amie", includeHint: false });
    await gradeSceneAnswer({ language: "es", scene: review.prompt, term: "amigo", translation: "friend", userReply: "amiga", includeHint: false });
    await generateSentence("es", "gracias", "thank you");
    assert.match(requests[2].system, /amie for ami.*oe for œ.*non for nom/);
    assert.match(requests[2].system, /a missing or wrong article/);
    assert.doesNotMatch(requests[3].system, /amie for ami/);
    assert.doesNotMatch(requests[4].system, /idiomatic everyday French/);
    await gradeSceneAnswer({
      language: "fr", scene: "You introduce a friend. Voici mon ___.", term: "ami",
      translation: "friend", userReply: "amie", includeHint: true,
    });
    assert.match(requests[5].system, /amie for ami.*oe for œ.*non for nom/);
    assert.match(requests[5].system, /a missing or wrong article/);
    console.log(`French curriculum smoke passed: ${words.length} seeded entries, placement, quiz/reveal, review prompt, and non-French prompt isolation (API stubs).`);
  } finally {
    globalThis.fetch = originalFetch;
    if (userId) {
      await prisma.message.deleteMany({ where: { userId } });
      await prisma.card.deleteMany({ where: { userId } });
      await prisma.user.delete({ where: { id: userId } });
    }
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
