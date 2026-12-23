import assert from "node:assert/strict";
import { test } from "node:test";
import { WORD_LISTS } from "../src/lib/words";

const originalTerms = `
こんにちは ありがとう お願いします はい いいえ 今日 明日 昨日
時間 日 夜 家 仕事 水 食べ物 コーヒー
友達 家族 お金 町 道 車 店 本
男の人 女の人 子供 名前 年 一週間 生活 世界
物 手 心 です ある いる する 行く
来る 見る 知る 欲しい できる 言う 話す 食べる
飲む 買う 探す 思う 分かる 勉強する 待つ 手伝う
寝る いい 悪い 大きい 小さい 新しい 古い 嬉しい
簡単 難しい 高い 疲れた ここ そこ たくさん いつも
今 おはよう おやすみなさい お元気ですか すみません 大丈夫 いくらですか 分かりません
ゆっくり話してください はじめまして 頑張って またね いただきます やばい マジで うざい
めっちゃ だるい ウケる 微妙 お疲れ おいしい 好き ごめんなさい
`.trim().split(/\s+/);

test("Japanese seeds preserve all 96 original terms at their existing ranks", () => {
  assert.deepEqual(WORD_LISTS.ja.slice(0, 96).map(({ term }) => term), originalTerms);
});

test("Japanese seeds have unique terms and non-empty lesson fields", () => {
  const words = WORD_LISTS.ja;
  assert.equal(new Set(words.map(({ term }) => term)).size, words.length);
  for (const [index, { term, translation, transliteration }] of words.entries()) {
    assert.ok(term.trim(), `Missing term at rank ${index + 1}`);
    assert.ok(translation.trim(), `Missing translation for ${term}`);
    assert.ok(transliteration?.trim(), `Missing transliteration for ${term}`);
  }
});

test("Japanese seeds use the audited glosses and phrase classification", () => {
  const updatedGlosses = {
    2: "thank you (casual)",
    5: "no / not at all (polite)",
    29: "year / age",
    31: "daily life / living",
    33: "thing (physical object)",
    56: "to help (with a task)",
    68: "tired (casual)",
    75: "good night (before bed)",
    78: "it's okay / no thanks / I'm fine",
    80: "I don't understand / I don't know",
    83: "do your best / good luck (casual)",
    84: "see you later (casual)",
  };
  for (const [rank, translation] of Object.entries(updatedGlosses)) {
    assert.equal(WORD_LISTS.ja[Number(rank) - 1].translation, translation, `Rank ${rank}`);
  }
  assert.equal(WORD_LISTS.ja[92].kind, "phrase");
});

test("Japanese seeds append the five everyday phrases at ranks 97–101", () => {
  assert.deepEqual(WORD_LISTS.ja.slice(96, 101), [
    { term: "ありがとうございます", translation: "thank you (polite)", transliteration: "arigatou gozaimasu", kind: "phrase" },
    { term: "こんばんは", translation: "good evening", transliteration: "konbanwa", kind: "phrase" },
    { term: "ごちそうさまでした", translation: "thanks for the meal (said after eating)", transliteration: "gochisousama deshita", kind: "phrase" },
    { term: "よろしくお願いします", translation: "nice to meet you / please treat me well", transliteration: "yoroshiku onegaishimasu", kind: "phrase" },
    { term: "ちょっと待って", translation: "wait a second (casual)", transliteration: "chotto matte", kind: "phrase" },
  ]);
});
