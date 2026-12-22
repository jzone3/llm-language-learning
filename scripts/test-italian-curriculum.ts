import assert from "node:assert/strict";
import { test } from "node:test";
import { ITALIAN_EXAMPLES } from "../src/lib/italian-examples";
import { WORD_LISTS } from "../src/lib/words";

test("Italian seed terms have unique, short bilingual examples", () => {
  const terms = WORD_LISTS.it.map(({ term }) => term);
  assert.equal(new Set(terms).size, terms.length);
  assert.deepEqual(new Set(ITALIAN_EXAMPLES.keys()), new Set(terms));
  for (const [term, [sentence, english]] of ITALIAN_EXAMPLES) {
    assert.ok(sentence && english, term);
    assert.ok(sentence.split(/\s+/).length <= 8, term);
  }
});

test("Italian glosses at the audited ranks show register and the sense used in the example", () => {
  for (const [rank, term, translation] of [
    [1, "ciao", "hi / bye (informal)"],
    [47, "dire", "to say / to tell"],
    [77, "buonanotte", "good night (nighttime farewell)"],
    [78, "come stai?", "how are you? (informal)"],
  ] as const) {
    assert.equal(WORD_LISTS.it[rank - 1].term, term);
    assert.equal(WORD_LISTS.it[rank - 1].translation, translation);
  }
});

test("Italian examples preserve the meaning without adding details", () => {
  assert.equal(ITALIAN_EXAMPLES.get("macchina")?.[1], "I go to work by car.");
  assert.equal(ITALIAN_EXAMPLES.get("sapere")?.[1], "I’d like to know what time you’re leaving.");
});

test("Italian reveals use curated examples, while French reveals and Italian scenes use the generator", async (t) => {
  const prompts: string[] = [];
  const generated = [
    { sentence: "Bonjour, comment ça va ?", sentence_en: "Hello, how are you?" },
    { scene: "You greet a friend.", sentence: "Le saluti con ___." },
  ];
  t.mock.method(globalThis, "fetch", async (_input: string, init: RequestInit) => {
    prompts.push(JSON.parse(String(init.body)).messages[0].content);
    return Response.json({ choices: [{ message: { content: JSON.stringify(generated[prompts.length - 1]) } }] });
  });
  process.env.OPENAI_API_KEY ??= "stub";
  const { generateSceneQuiz, generateSentence } = await import("../src/lib/llm");
  for (const { term, translation } of WORD_LISTS.it) {
    const [sentence, sentence_en] = ITALIAN_EXAMPLES.get(term)!;
    assert.deepEqual(await generateSentence("it", term, translation), { sentence, sentence_en });
  }
  assert.equal(prompts.length, 0);
  assert.deepEqual(await generateSentence("fr", "bonjour", "hello"), generated[0]);
  assert.match(prompts[0], /idiomatic everyday French/);
  const scene = await generateSceneQuiz({
    language: "it", term: "ciao", translation: "hello", kind: "word", level: "beginner",
  });
  assert.deepEqual(scene, generated[1]);
  assert.match(prompts[1], /exactly one ___ blank/);
});
