import assert from "node:assert/strict";
import { randomInt } from "node:crypto";
import { test } from "node:test";
import { WORD_LISTS } from "../src/lib/words";

test("German seed ranks retain the revised lexical items", () => {
  const words = WORD_LISTS.de;
  assert.equal(words.length, 105);
  assert.equal(new Set(words.map(({ term }) => term)).size, 105);
  assert.equal(words[43].term, "kennen");
  assert.equal(words[89].term, "der Quatsch");
  assert.equal(words[91].term, "die Kohle");
  for (const [rank, term] of [[91, "na ja"], [93, "passt schon"], [95, "alles klar"]] as const) {
    assert.ok(words[rank - 1].term === term && words[rank - 1].kind === "phrase");
  }
});

test("German lessons take a free guess, recall the new word, and accept word-level answers", async (t) => {
  const database = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(database.hostname), "Use a local test database.");
  process.env.OPENAI_API_KEY = "stub";
  process.env.OPENAI_BASE_URL = "https://openai.test/v1";
  process.env.WHATSAPP_GRAPH_BASE = "https://whatsapp.test";
  process.env.WHATSAPP_ACCESS_TOKEN = "stub";
  process.env.WHATSAPP_PHONE_NUMBER_ID = "123";

  const prompts: string[] = [];
  let sends = 0;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    if (new URL(request.url).hostname === "whatsapp.test") {
      return Response.json({ messages: [{ id: `wamid.german-test.${++sends}` }] });
    }
    assert.equal(request.url, "https://openai.test/v1/chat/completions");
    const { messages } = await request.json();
    const [system, user] = messages.map(({ content }: { content: string }) => content);
    prompts.push(system);
    let output: object;
    if (user.startsWith("Word:")) {
      output = { sentence: "Ich habe keine Ahnung.", sentence_en: "I have no idea." };
    } else {
      const payload = JSON.parse(user);
      if ("userReply" in payload) {
        assert.equal(payload.userReply, "keine Ahnung");
        assert.match(system, /bare word or phrase is enough.*ignore its grammar/);
        output = { correct: true, feedback: "Correct!" };
      } else {
        output = { scene: "Someone asks where the keys are. You have no idea.", sentence: "Ich habe ___." };
      }
    }
    return Response.json({ choices: [{ message: { content: JSON.stringify(output) } }] });
  });

  const { prisma } = await import("../src/lib/db");
  const { handleReply, sendLesson } = await import("../src/lib/engine");
  const { generateSentence } = await import("../src/lib/llm");
  let userId: string | undefined;
  try {
    const words = await prisma.word.findMany({ where: { language: "de" }, orderBy: { rank: "asc" } });
    assert.deepEqual(
      words.map(({ rank, term, translation, kind }) => ({ rank, term, translation, kind })),
      WORD_LISTS.de.map(({ term, translation, kind = "word" }, i) => ({ rank: i + 1, term, translation, kind })),
    );
    const word = (term: string) => {
      const match = words.find((entry) => entry.term === term);
      assert.ok(match, term);
      return match;
    };
    const target = word("keine Ahnung");
    const user = await prisma.user.create({
      data: {
        phone: `+1555${randomInt(1_000_000, 10_000_000)}`, language: "de", verified: true,
        placementDone: true, wantsImages: false, newWordsPerDay: 1, wordQueue: JSON.stringify([target.id]),
      },
    });
    userId = user.id;
    const lesson = await sendLesson(user, { includeNewWords: true });
    assert.equal(lesson?.body, "🆕 Guess the meaning:\nkeine Ahnung");
    assert.deepEqual(await generateSentence("de", "keine Ahnung", "no idea"), { sentence: "Ich habe keine Ahnung.", sentence_en: "I have no idea." });
    const reveal = await handleReply(user, "no idea");
    assert.match(reveal.text, /^✅ Yes — no idea\n\n🗣️ And how do you say "no idea"\?$/);
    assert.equal(await prisma.card.count({ where: { userId } }), 0);
    const recall = await handleReply(user, "keine Ahnung");
    assert.match(recall.text, /^✅ Correct!\n\n👋 Done — see you tomorrow!$/);
    assert.match(prompts[0], /Kohle as cash, not coal.*article in the entry shows gender/);

    const card = await prisma.card.findUniqueOrThrow({ where: { userId_wordId: { userId, wordId: target.id } } });
    await prisma.card.update({ where: { id: card.id }, data: { due: new Date(0) } });
    const review = await sendLesson(user, { includeNewWords: false });
    assert.match(review?.body ?? "", /Ich habe ___\./);
    assert.match(prompts[2], /cue one vocabulary item, not a grammar form.*blank the whole phrase/i);
    const reply = await handleReply(user, "keine Ahnung");
    assert.match(reply.text, /^✅ Correct!/);
    assert.equal(sends, 2);
    assert.deepEqual(
      (await prisma.reviewLog.findMany({ where: { userId }, orderBy: { createdAt: "asc" } })).map(({ kind, rating, firstTry }) => ({ kind, rating, firstTry })),
      [{ kind: "recall", rating: 3, firstTry: true }, { kind: "review", rating: 3, firstTry: true }],
    );
  } finally {
    if (userId) {
      await prisma.message.deleteMany({ where: { userId } });
      await prisma.card.deleteMany({ where: { userId } });
      await prisma.user.delete({ where: { id: userId } });
    }
    await prisma.$disconnect();
  }
});
