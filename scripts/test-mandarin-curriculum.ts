import assert from "node:assert/strict";
import { test } from "node:test";
import { WORD_LISTS } from "../src/lib/words";

test("Mandarin seeds keep corrected items at their existing ranks", () => {
  const words = WORD_LISTS.zh;
  assert.equal(new Set(words.map(({ term }) => term)).size, words.length);
  assert.ok(words.every(({ transliteration }) => transliteration?.normalize("NFC") === transliteration && transliteration));
  assert.equal(words[40].term, "知道");
  assert.equal(words[40].transliteration, "zhīdao");
  assert.equal(words[72].term, "你好吗？");
  assert.match(words[72].translation, /rarely casual small talk/);
  assert.equal(words[75].translation, "how much is it?");
  assert.equal(words[83].term, "帅");
  assert.equal(words[83].kind, undefined);
  assert.equal(words[84].term, "哇塞");
  assert.equal(words[84].transliteration, "wāsāi");
  assert.equal(words[89].term, "厉害");
  assert.equal(words[89].kind, undefined);
  assert.deepEqual(
    words.slice(90).map(({ term }) => term),
    ["没有", "可以", "饭", "最近怎么样？", "没关系", "不客气", "我听不懂", "靠谱", "打卡", "社恐", "绝了"]
  );
});

test("Mandarin lesson generation and vocabulary grading send Mandarin-specific guidance", async (t) => {
  process.env.OPENAI_API_KEY = "stub";
  const prompts: string[] = [];
  const responses = [
    { sentence: "我买了一本书。", sentence_en: "I bought a book.", reading: "Wǒ mǎi le yì běn shū." },
    { correct: true, feedback: "✓" },
    { sentence: "Compré un libro.", sentence_en: "I bought a book." },
    { scene: "You buy a book.", sentence: "我___了一本书。", reading: "Wǒ ___ le yì běn shū." },
    { correct: true, feedback: "Correct!" },
  ];
  t.mock.method(globalThis, "fetch", async (_input: string, init: RequestInit) => {
    prompts.push(JSON.parse(init.body as string).messages[0].content);
    return Response.json({ choices: [{ message: { content: JSON.stringify(responses.shift()) } }] });
  });
  const { generateSceneQuiz, generateSentence, gradeSceneAnswer } = await import("../src/lib/llm");

  const example = await generateSentence("zh", "书", "book");
  assert.equal(example.sentence, "我买了一本书。");
  assert.match(prompts[0], /simplified Chinese.*natural spoken Mandarin.*一本书, 一辆车, 一杯水/);
  assert.match(prompts[0], /never put 请 at the end.*negate 有 with 没\/没有/);

  const answer = await gradeSceneAnswer({ language: "zh", scene: "to buy", term: "买", translation: "to buy", transliteration: "mǎi", userReply: "買", includeHint: false });
  assert.equal(answer.correct, true);
  assert.match(prompts[1], /not sentence grammar.*simplified or traditional.*tone marks, tone numbers, or no tones.*v or u for ü.*optional erhua.*卖 mài is not 买 mǎi/);

  await generateSentence("es", "libro", "book");
  assert.doesNotMatch(prompts[2], /Mandarin|Chinese/);
  const target = { language: "zh", term: "买", translation: "to buy", transliteration: "mǎi" };
  const scene = await generateSceneQuiz({ ...target, kind: "word", level: "beginner" });
  assert.match(scene.sentence, /___/);
  assert.match(prompts[3], /simplified Chinese.*natural spoken Mandarin.*avoid textbook calques/);
  await gradeSceneAnswer({ ...target, scene: scene.scene, userReply: "買", includeHint: true });
  assert.match(prompts[4], /simplified or traditional.*v or u for ü.*卖 mài is not 买 mǎi/);
});
