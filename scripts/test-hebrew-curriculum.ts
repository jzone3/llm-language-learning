import assert from "node:assert/strict";
import { test } from "node:test";
import { WORD_LISTS } from "../src/lib/words";

test("Hebrew seeds keep audited entries at their existing ranks", () => {
  const words = WORD_LISTS.he;
  assert.equal(words.length, 115);
  assert.equal(new Set(words.map(({ term }) => term)).size, words.length);
  for (const { term, translation, transliteration } of words) {
    assert.ok(translation.trim(), `Missing translation for ${term}`);
    assert.ok(transliteration?.trim(), `Missing transliteration for ${term}`);
  }

  assert.deepEqual(words[25], { term: "אישה", translation: "woman / wife", transliteration: "isha" });
  assert.deepEqual(words[27], { term: "שם", translation: "name", transliteration: "shem" });
  assert.deepEqual(words[79], { term: "שָׁם", translation: "there", transliteration: "sham" });
  assert.deepEqual(words[94], {
    term: "אני לא מבין / מבינה",
    translation: "I don't understand",
    transliteration: "ani lo mevin (m) / ani lo mevina (f)",
    kind: "phrase",
  });
  assert.deepEqual(words[106], {
    term: "וואלה", translation: "really? / wow (slang)", transliteration: "vala", kind: "slang",
  });
  assert.deepEqual(words[112], {
    term: "לא נורא", translation: "no big deal / it's fine", transliteration: "lo nora", kind: "phrase",
  });
});

test("Hebrew lesson and review prompts include guidance for everyday Israeli usage", async (t) => {
  const prompts: string[] = [];
  const example = { sentence: "אני כאן.", sentence_en: "I'm here.", reading: "Ani kan." };
  const scene = { scene: "You tell a friend you've arrived.", sentence: "אני ___.", reading: "Ani ___." };
  const grade = { correct: true, feedback: "Correct!" };
  const responses = [example, scene, grade, { ...scene, reading: "" }];
  t.mock.method(globalThis, "fetch", async (_input: string, init: RequestInit) => {
    const { messages } = JSON.parse(String(init.body));
    assert.equal(messages[0].role, "system");
    prompts.push(messages[0].content);
    return Response.json({ choices: [{ message: { content: JSON.stringify(responses.shift()) } }] });
  });

  process.env.OPENAI_API_KEY = "stub";
  const { generateSentence, generateSceneQuiz, gradeSceneAnswer } = await import("../src/lib/llm");
  const target = { language: "he", term: "כאן", translation: "here", transliteration: "kan" };
  const sceneInput = { ...target, kind: "word", level: "beginner" };

  assert.deepEqual(await generateSentence(target.language, target.term, target.translation), example);
  assert.match(prompts[0], /natural, everyday modern Israeli Hebrew without niqqud/);
  assert.match(prompts[0], /disambiguate, such as שָׁם/);
  assert.match(prompts[0], /pairing אף פעם with לא/);
  assert.match(prompts[0], /beginner-friendly Latin transliteration of modern Hebrew/);

  assert.deepEqual(await generateSceneQuiz(sceneInput), scene);
  assert.match(prompts[1], /natural, everyday modern Israeli Hebrew without niqqud and match the register/);
  assert.match(prompts[1], /keep exactly one ___ in the same place/);

  assert.deepEqual(await gradeSceneAnswer({
    ...target, scene: scene.scene, userReply: "פה", includeHint: true,
  }), grade);
  assert.match(prompts[2], /check only the target vocabulary, not sentence grammar/);
  assert.match(prompts[2], /בלגן\/בלאגן/);
  assert.match(prompts[2], /ch\/kh\/h for ח\/כ/);
  assert.match(prompts[2], /gender\/number inflections/);
  assert.match(prompts[2], /פה for כאן, אוטו for מכונית/);
  assert.match(prompts[2], /Do not count a different Hebrew word with another meaning as a typo/);

  await assert.rejects(generateSceneQuiz(sceneInput), /Use exactly one blank on a single line/);
});
