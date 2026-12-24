/**
 * Hit rate of one-word voice answers (text-to-speech clips of about half a second),
 * through the real transcribeAudio and grader, with and without the fallback pass.
 * "wrong word accepted" is the same clip quizzed on a different word: it must not pass.
 *
 * Run: npx tsx --env-file=.env scripts/eval-short-voice.ts [he ja ko zh ru ...]
 * Needs OPENAI_API_KEY and a seeded DATABASE_URL. Clips are cached in /tmp/vocabtext-short-voice.
 */
import fs from "node:fs";
import OpenAI from "openai";

const DIR = "/tmp/vocabtext-short-voice";
const VOICES = ["nova", "onyx", "fable"] as const;
const LANGS = process.argv.slice(2).length ? process.argv.slice(2) : ["he", "ja", "ko", "zh", "ru"];

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (i < items.length) await fn(items[i++]); }));
}

async function main() {
  const openai = new OpenAI();
  const { prisma } = await import("../src/lib/db");
  const { transcribeAudio, transcriptionPrompt, gradeSceneAnswer } = await import("../src/lib/llm");
  fs.mkdirSync(DIR, { recursive: true });
  type Word = { language: string; term: string; translation: string; transliteration: string | null };
  const jobs: { word: Word; other: Word; voice: string }[] = [];
  for (const language of LANGS) {
    const words = (await prisma.word.findMany({ where: { language, kind: "word" }, orderBy: { rank: "asc" }, take: 60 }))
      .filter((w) => !/\s/.test(w.term) && [...w.term].length <= 4)
      .slice(0, 8);
    words.forEach((word, i) => VOICES.forEach((voice) => jobs.push({ word, other: words[(i + 3) % words.length], voice })));
  }
  const prompt = (w: Word) =>
    transcriptionPrompt(w.language, [{ type: "recall", wordId: "x", prompt: "", answer: w.transliteration ? `${w.term} (${w.transliteration})` : w.term }]);
  const graded = new Map<string, Promise<boolean>>();
  const grade = (w: Word, text: string) => {
    if (!text) return Promise.resolve(false);
    const key = `${w.language}|${w.term}|${text}`;
    if (!graded.has(key))
      graded.set(key, gradeSceneAnswer({ language: w.language, scene: `How do you say "${w.translation}"?`, term: w.term, translation: w.translation, transliteration: w.transliteration, userReply: text, includeHint: false }).then((r) => r.correct));
    return graded.get(key)!;
  };
  const tally: Record<string, { n: number; before: number; after: number; wrongBefore: number; wrongAfter: number }> = {};
  await pool(jobs, 5, async ({ word, other, voice }) => {
    const file = `${DIR}/${word.language}-${voice}-${Buffer.from(word.term).toString("hex")}.ogg`;
    if (!fs.existsSync(file)) {
      const speech = await openai.audio.speech.create({ model: "tts-1", voice, input: `${word.term}.`, response_format: "opus" });
      fs.writeFileSync(file, Buffer.from(await speech.arrayBuffer()));
    }
    const audio = new Uint8Array(fs.readFileSync(file)).buffer;
    const type = "audio/ogg; codecs=opus";
    const fallback = transcriptionPrompt(word.language, []);
    const [before, after, wrongBefore, wrongAfter] = await Promise.all([
      transcribeAudio(audio, type, prompt(word)),
      transcribeAudio(audio, type, prompt(word), fallback),
      transcribeAudio(audio, type, prompt(other)),
      transcribeAudio(audio, type, prompt(other), fallback),
    ]);
    const marks = await Promise.all([grade(word, before), grade(word, after), grade(other, wrongBefore), grade(other, wrongAfter)]);
    const t = (tally[word.language] ??= { n: 0, before: 0, after: 0, wrongBefore: 0, wrongAfter: 0 });
    t.n++;
    t.before += Number(marks[0]);
    t.after += Number(marks[1]);
    t.wrongBefore += Number(marks[2]);
    t.wrongAfter += Number(marks[3]);
    console.log(`${word.language} ${voice} ${word.term}: before ${JSON.stringify(before)} → after ${JSON.stringify(after)}`);
  });
  console.log("\n| Language | Clips | Right before | Right after | Wrong word accepted before | after |\n|---|---|---|---|---|---|");
  for (const [language, t] of Object.entries(tally))
    console.log(`| ${language} | ${t.n} | ${t.before} | ${t.after} | ${t.wrongBefore} | ${t.wrongAfter} |`);
  await prisma.$disconnect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
