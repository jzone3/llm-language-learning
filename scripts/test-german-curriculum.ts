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

test("German quizzes avoid overlapping distractors and accept word-level answers", async (t) => {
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
      if ("learner_reply" in payload) {
        assert.equal(payload.learner_reply, "no idea");
        assert.match(system, /"keine Ahnung", "no idea" is the correct English meaning/);
        output = { results: [{ answer: "no idea", correct: false, feedback: "" }] };
      } else if ("userReply" in payload) {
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
  const { buildOptions, handleReply, sendLesson } = await import("../src/lib/engine");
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
    const unrelated = [word("viel Glück"), word("wie bitte?")];
    for (const [first, second] of [
      ["es tut mir leid", "Entschuldigung"],
      ["kein Problem", "passt schon"],
      ["tschüss", "bis später"],
      ["tschüss", "auf Wiedersehen"],
    ]) {
      const target = word(first);
      const overlap = word(second);
      const options = buildOptions(target, [target, overlap, ...unrelated]);
      assert.deepEqual(new Set(options.options), new Set([target, ...unrelated].map(({ translation }) => translation)));
      assert.equal(options.options[options.correctIndex], target.translation);

      const [distractor] = unrelated;
      const { options: alternativeOptions } = buildOptions(distractor, [distractor, target, overlap]);
      assert.equal(alternativeOptions.length, 2, `kept two forms of ${first}`);
    }

    const target = word("keine Ahnung");
    const user = await prisma.user.create({
      data: {
        phone: `+1555${randomInt(1_000_000, 10_000_000)}`, language: "de", verified: true,
        placementDone: true, wantsImages: false, newWordsPerDay: 1, wordQueue: JSON.stringify([target.id]),
      },
    });
    userId = user.id;
    const lesson = await sendLesson(user, { includeNewWords: true });
    assert.match(lesson?.body ?? "", /keine Ahnung.*\n.*no idea/);
    const reveal = await handleReply(user, "no idea");
    assert.match(reveal.text, /1\/1.*\n+1\. ✓ keine Ahnung/);
    assert.match(reveal.text, /Ich habe keine Ahnung\.\nI have no idea\./);
    assert.match(prompts[1], /Kohle as cash, not coal.*article in the entry shows gender/);

    const card = await prisma.card.findUniqueOrThrow({ where: { userId_wordId: { userId, wordId: target.id } } });
    await prisma.card.update({ where: { id: card.id }, data: { due: new Date(0) } });
    const review = await sendLesson(user, { includeNewWords: false });
    assert.match(review?.body ?? "", /Ich habe ___\./);
    assert.match(prompts[2], /cue one vocabulary item, not a grammar form.*blank the whole phrase/i);
    const reply = await handleReply(user, "keine Ahnung");
    assert.match(reply.text, /✓ Correct! keine Ahnung/);
    assert.equal(sends, 2);
  } finally {
    if (userId) {
      await prisma.message.deleteMany({ where: { userId } });
      await prisma.card.deleteMany({ where: { userId } });
      await prisma.user.delete({ where: { id: userId } });
    }
    await prisma.$disconnect();
  }
});
