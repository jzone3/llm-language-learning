// Run with seeded local Postgres: npx tsx --env-file=.env --test scripts/test-sentence-readings.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

const examples = [
  { language: "ja", name: "Japanese", term: "水", system: "Hepburn romaji",
    sentence: "水をください。", reading: "Mizu o kudasai.", sentence_en: "Water, please.",
    blank: "___をください。", blankReading: "___ o kudasai." },
  { language: "ko", name: "Korean", term: "물", system: "Revised Romanization",
    sentence: "물 좀 주세요.", reading: "Mul jom juseyo.", sentence_en: "Water, please.",
    blank: "___ 좀 주세요.", blankReading: "___ jom juseyo." },
  { language: "zh", name: "Mandarin", term: "水", system: "pinyin with tone marks",
    sentence: "请给我一杯水。", reading: "Qǐng gěi wǒ yì bēi shuǐ.", sentence_en: "Please give me a glass of water.",
    blank: "请给我一杯___。", blankReading: "Qǐng gěi wǒ yì bēi ___." },
  { language: "ru", name: "Russian", term: "вода", system: "beginner-friendly Latin transliteration",
    sentence: "Можно воды?", reading: "Mozhno vody?", sentence_en: "Can I have some water?",
    blank: "Можно ___?", blankReading: "Mozhno ___?" },
  { language: "he", name: "Hebrew", term: "מים", system: "beginner-friendly Latin transliteration of modern Hebrew",
    sentence: "אפשר מים?", reading: "Efshar mayim?", sentence_en: "Can I have some water?",
    blank: "אפשר ___?", blankReading: "Efshar ___?" },
  { language: "es", name: "Spanish", term: "agua",
    sentence: "¿Me das agua?", sentence_en: "Can you give me some water?",
    blank: "¿Me das ___?" },
];

const scene = "You're thirsty and ask for a drink.";

test("sentence readings in learner messages", async (t) => {
  const database = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(database.hostname), "Use a local test database");
  process.env.OPENAI_API_KEY = "stub";
  process.env.OPENAI_BASE_URL = "https://openai.test/v1";
  process.env.WHATSAPP_GRAPH_BASE = "https://whatsapp.test";
  delete process.env.WHATSAPP_QUIZ_TEMPLATE;
  let respond: (input: string, init: RequestInit) => Response;
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => respond(input, init));
  const { prisma } = await import("../src/lib/db");
  const { sendLesson, handleReply, parseQuizItems } = await import("../src/lib/engine");
  const { generateSceneQuiz } = await import("../src/lib/llm");
  t.after(() => prisma.$disconnect());

  for (const example of examples) {
    await t.test(example.name, async (t) => {
      const word = await prisma.word.findFirstOrThrow({ where: { language: example.language, term: example.term } });
      const user = await prisma.user.create({
        data: { phone: `reading-test-${randomUUID()}`, language: example.language, newWordsPerDay: 1, wordQueue: JSON.stringify([word.id]) },
      });
      t.after(async () => {
        await prisma.message.deleteMany({ where: { userId: user.id } });
        await prisma.card.deleteMany({ where: { userId: user.id } });
        await prisma.user.delete({ where: { id: user.id } });
      });

      const sent: string[] = [];
      const generationPrompts: string[] = [];
      const gradingInputs: unknown[] = [];
      respond = (input, init) => {
        const payload = JSON.parse(String(init.body));
        if (new URL(input).hostname === "whatsapp.test") {
          sent.push(payload.text.body);
          return Response.json({});
        }
        assert.equal(input, "https://openai.test/v1/chat/completions");
        const [system, user] = payload.messages.map((message: { content: string }) => message.content);
        let result;
        if (user.startsWith("Word:")) {
          generationPrompts.push(system);
          result = { sentence: example.sentence, sentence_en: example.sentence_en, reading: example.reading };
        } else {
          const prompt = JSON.parse(user);
          if ("learner_reply" in prompt) {
            result = { results: [{ answer: prompt.learner_reply, correct: true, feedback: "✓" }] };
          } else if ("userReply" in prompt) {
            gradingInputs.push(prompt);
            result = { correct: true, feedback: "Correct!" };
          } else {
            generationPrompts.push(system);
            result = { scene, sentence: example.blank, reading: example.blankReading };
          }
        }
        return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
      };

      const quiz = await sendLesson(user, { includeNewWords: true });
      assert.ok(quiz?.quizItems);
      const [item] = parseQuizItems(quiz.quizItems);
      assert.ok(item.type === "new");
      const reveal = await handleReply(user, "abc"[item.correctIndex]);
      assert.equal(reveal.text, [
        "1/1 🎉", "",
        ...(word.transliteration ? ["1. ✓", word.term, word.transliteration] : [`1. ✓ ${word.term}`]),
        "= water", example.sentence, ...(example.reading ? [example.reading] : []), example.sentence_en,
      ].join("\n"));

      await prisma.card.updateMany({ where: { userId: user.id }, data: { due: new Date(0) } });
      const reviewQuiz = await sendLesson(user, { includeNewWords: false });
      assert.equal(reviewQuiz?.body, sent[1]);
      assert.equal(sent[1], [
        scene, example.blank, ...(example.blankReading ? [example.blankReading] : []),
        "Reply with just the missing word or phrase.", "", "Reply with your answers (text or voice note).",
      ].join("\n"));
      await handleReply(user, word.term);
      assert.deepEqual(gradingInputs, [{
        language: example.language, scene: `${scene}\n${example.blank}`,
        term: word.term, translation: word.translation, transliteration: word.transliteration,
        userReply: word.term, includeHint: true,
      }]);
      assert.equal(generationPrompts.length, 2);
      if (example.system) {
        for (const prompt of generationPrompts) {
          assert.ok(prompt.includes(example.system));
          assert.match(prompt, /"reading":/);
        }
        assert.match(generationPrompts[1], /keep exactly one ___ in the same place/);
      } else {
        for (const prompt of generationPrompts) assert.doesNotMatch(prompt, /"reading":/);
      }
      if (process.env.SHOW_SENTENCE_READINGS === "1" && example.reading) {
        console.log(`## ${example.name}\n\nNew-word reveal:\n\n\`\`\`text\n${reveal.text}\n\`\`\`\n\nReview quiz:\n\n\`\`\`text\n${sent[1]}\n\`\`\`\n`);
      }
    });
  }
  await t.test("non-Latin scenes reject a reading with no blank", async () => {
    respond = () => Response.json({
      choices: [{ message: { content: JSON.stringify({ scene, sentence: "___をください。", reading: "Mizu o kudasai." }) } }],
    });
    await assert.rejects(
      generateSceneQuiz({ language: "ja", term: "水", translation: "water", level: "beginner", kind: "word" }),
      /Use exactly one blank on a single line/,
    );
  });
});
