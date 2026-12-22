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

test("Italian reveals use curated examples without contacting OpenAI", async (t) => {
  t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network call");
  });
  process.env.OPENAI_API_KEY ??= "stub";
  const { generateSentence } = await import("../src/lib/llm");
  for (const { term, translation } of WORD_LISTS.it) {
    const [sentence, sentence_en] = ITALIAN_EXAMPLES.get(term)!;
    assert.deepEqual(await generateSentence("it", term, translation), { sentence, sentence_en });
  }
});
