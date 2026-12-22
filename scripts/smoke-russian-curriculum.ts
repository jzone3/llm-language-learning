// Run after seeding a local database: npx tsx --env-file=.env scripts/smoke-russian-curriculum.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { prisma } from "../src/lib/db";
import { POST as startPlacement } from "../src/app/api/placement/start/route";
import { WORD_LISTS } from "../src/lib/words";

async function main() {
  const databaseUrl = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(databaseUrl.hostname), "Use a local test database.");
  const words = await prisma.word.findMany({ where: { language: "ru" }, orderBy: { rank: "asc" } });
  const seeds = WORD_LISTS.ru;
  assert.equal(words.length, 91);
  assert.equal(new Set(seeds.map(({ term }) => term)).size, 91);
  assert.deepEqual(words.map(({ rank, term, translation }) => [rank, term, translation]),
    seeds.map(({ term, translation }, i) => [i + 1, term, translation]));

  const user = await prisma.user.create({
    data: { phone: `russian-curriculum-smoke-${randomUUID()}`, verified: true, language: "ru", placementToken: randomUUID() },
  });

  try {
    const response = await startPlacement(new NextRequest("http://localhost/api/placement/start", {
      method: "POST",
      body: JSON.stringify({ phone: user.phone, token: user.placementToken }),
    }));
    assert.equal(response.status, 200);
    const { items } = await response.json() as { items: { term: string; options: string[] }[] };
    assert.equal(items.length, 10);
    assert.ok(items.find((item) => item.term === "есть (о наличии)")?.options.some((option) => option.startsWith("there is / there are")));
    assert.ok(items.find((item) => item.term === "есть (о еде)")?.options.includes("to eat"));
    console.log("Russian placement: both senses of есть are distinguishable in the seeded quiz.");

    const originalFetch = globalThis.fetch;
    const prompts: string[] = [];
    process.env.OPENAI_API_KEY = "stub";
    globalThis.fetch = async (_input, init) => {
      const { messages } = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
      prompts.push(messages[0].content);
      const example = [
        { sentence: "Я ем суп.", sentence_en: "I'm eating soup.", reading: "Ya yem sup." },
        { sentence: "Como sopa.", sentence_en: "I'm eating soup." },
        { scene: "You have a question.", sentence: "У меня ___ вопрос.", reading: "U menya ___ vopros." },
        { correct: true, feedback: "✓" },
        { results: [{ answer: "no idea", correct: false, feedback: "missed" }] },
      ][prompts.length - 1];
      return Response.json({ choices: [{ message: { content: JSON.stringify(example) } }] });
    };
    try {
      const { generateSceneQuiz, generateSentence, gradeAnswers, gradeSceneAnswer } = await import("../src/lib/llm");
      await generateSentence("ru", "есть (о еде)", "to eat");
      await generateSentence("es", "comer", "to eat");
      assert.match(prompts[0], /sense labels.*idiomatic Russian.*inflecting naturally.*ё/);
      assert.doesNotMatch(prompts[1], /sense labels|Russian|ё/);
      console.log("Example-generation request: Russian-only sense, grammar, and ё guidance sent (OpenAI stubbed).");

      const language = "ru";
      const { term, translation, transliteration, kind } = words[36];
      const target = { language, term, translation, transliteration };
      const scene = await generateSceneQuiz({ ...target, kind, level: "beginner" });
      assert.equal(scene.sentence, "У меня ___ вопрос.");
      assert.equal(scene.reading, "U menya ___ vopros.");
      assert.match(prompts[2], /sense labels.*having something from eating it.*don't make the blank a grammar exercise/);
      await gradeSceneAnswer({ ...target, scene: scene.scene, userReply: "есть", includeHint: false });
      assert.match(prompts[3], /vocabulary, not grammar.*е for ё.*natural synonyms/);

      const { buildOptions } = await import("../src/lib/engine");
      for (const word of words.slice(83, 85)) {
        assert.equal(word.translation, "cool / great (informal)");
        const { options, correctIndex } = buildOptions(word, words);
        assert.equal(options[correctIndex], word.translation);
        assert.equal(options.filter((option) => option.includes("cool") || option.includes("great")).length, 1);
      }
      const idiom = words[82];
      assert.equal(idiom.term, "понятия не имею");
      const { options, correctIndex } = buildOptions(idiom, words);
      const graded = await gradeAnswers(language, [{
        type: "new", wordId: idiom.id, prompt: idiom.term, answer: idiom.translation, options, correctIndex,
      }], "no idea");
      assert.match(prompts[4], /"no idea" is correct.*понятия не имею.*not as a skipped item/);
      assert.equal(graded[0].correct, true, "The exact option overrides the model's incorrect flag.");
      console.log("Russian review and options: bare vocabulary answers, synonym guidance, and 'no idea' covered (OpenAI stubbed).");
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
  }
}

main().finally(() => prisma.$disconnect());
