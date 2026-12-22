import assert from "node:assert/strict";
import { test } from "node:test";
import { WORD_LISTS } from "../src/lib/words";

test("Spanish usage corrections keep their existing seed ranks", () => {
  const expected = [
    [3, "por favor", "please", "phrase"],
    [22, "coche", "car (common in Spain and Mexico)", "word"],
    [43, "ser", "to be (identity, traits, where an event takes place)", "word"],
    [44, "estar", "to be (state, where someone or something is)", "word"],
    [50, "saber", "to know (facts or how to do something)", "word"],
    [118, "chévere", "cool (colloquial in parts of Latin America)", "slang"],
    [128, "buenas tardes", "good afternoon (also an early-evening greeting)", "phrase"],
  ] as const;
  for (const [rank, term, translation, kind] of expected) {
    const seed = WORD_LISTS.es[rank - 1];
    assert.deepEqual([seed.term, seed.translation, seed.kind ?? "word"], [term, translation, kind], `Rank ${rank}`);
  }
});

test("Spanish examples and scenes use the gloss's sense and register, and one form of a paired entry", async (t) => {
  const prompts: { system: string; user: string }[] = [];
  const example = { sentence: "El agua está fría.", sentence_en: "The water is cold." };
  const scene = { scene: "You greet a friend in Madrid.", sentence: "¿Qué pasa, ___?" };
  t.mock.method(globalThis, "fetch", async (_input: string, init: RequestInit) => {
    const [system, user] = JSON.parse(String(init.body)).messages.map((m: { content: string }) => m.content);
    prompts.push({ system, user });
    return Response.json({ choices: [{ message: { content: JSON.stringify(prompts.length === 1 ? example : scene) } }] });
  });
  process.env.OPENAI_API_KEY = "stub";
  process.env.OPENAI_BASE_URL = "https://openai.test/v1";
  const { generateSceneQuiz, generateSentence } = await import("../src/lib/llm");

  assert.deepEqual(await generateSentence("es", "agua", "water"), example);
  const { term, translation } = WORD_LISTS.es[119];
  assert.deepEqual(await generateSceneQuiz({ language: "es", term, translation, kind: "slang", level: "beginner" }), scene);
  assert.equal(prompts[0].user, "Word: agua (water)");
  assert.equal(JSON.parse(prompts[1].user).term, "tío / tía");
  for (const { system } of prompts) {
    assert.match(system, /sense and register given by the gloss.*regional cues/);
    assert.match(system, /el agua fría, la mano derecha/);
    assert.match(system, /variants separated by a slash, use just the form that fits the context/);
  }
});
