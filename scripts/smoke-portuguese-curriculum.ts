// Run against a seeded local Postgres: npx tsx --env-file=.env scripts/smoke-portuguese-curriculum.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { WORD_LISTS } from "../src/lib/words";

async function main() {
  process.env.OPENAI_API_KEY = "stub";
  process.env.OPENAI_BASE_URL = "https://openai.invalid/v1";
  process.env.WHATSAPP_GRAPH_BASE = "https://whatsapp.invalid";

  const prompts: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname === "whatsapp.invalid") return Response.json({ messages: [] });
    assert.equal(url.hostname, "openai.invalid");
    assert.equal(url.pathname, "/v1/chat/completions");
    const { messages } = JSON.parse(String(init?.body));
    const prompt: string = messages[0].content;
    prompts.push(prompt);
    const result = prompt.includes("example sentences")
      ? { sentence: "Boa noite! Tudo bem?", sentence_en: "Good evening! How are you?" }
      : prompt.includes("next week's vocabulary")
        ? { wordIds: [JSON.parse(messages[1].content).candidates[0].id] }
        : "includeHint" in JSON.parse(messages[1].content)
          ? { correct: true, feedback: "Correct!" }
          : prompt.includes("Set up a vivid, everyday situation")
            ? { scene: "Your friend didn't sleep well and is grumpy.", sentence: "Ele está de ___ humor." }
            : { results: [{ answer: "no idea", correct: false, feedback: "" }] };
    return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
  };

  const { prisma } = await import("../src/lib/db");
  const { POST: start } = await import("../src/app/api/placement/start/route");
  const { POST: submit } = await import("../src/app/api/placement/submit/route");
  const { generateSceneQuiz, generateSentence, gradeAnswers, gradeSceneAnswer, pickNextWords } = await import("../src/lib/llm");
  const { buildOptions } = await import("../src/lib/engine");
  const data = { phone: "+15550009998", token: randomUUID() };
  let userId: string | undefined;
  try {
    const words = await prisma.word.findMany({ where: { language: "pt" }, orderBy: { rank: "asc" } });
    assert.deepEqual(words.map(({ term, translation, kind }) => ({ term, translation, kind })),
      WORD_LISTS.pt.map(({ term, translation, kind = "word" }) => ({ term, translation, kind })));
    for (const [rank, term, translation] of [
      [31, "hora", "hour / time of day"],
      [45, "conhecer", "to be familiar with (a person, place, or thing) / to meet (for the first time)"],
      [61, "mau", "bad (e.g. bad mood)"],
      [64, "novo", "new / young (of a person)"],
      [90, "beleza", "all right / sounds good (informal in Brazil)"],
    ] as const) {
      const word = words[rank - 1];
      assert.equal(word.rank, rank);
      assert.equal(word.term, term);
      assert.equal(word.translation, translation);
    }
    const request = (body: object) =>
      new NextRequest("http://localhost", { method: "POST", body: JSON.stringify(body) });
    const user = await prisma.user.create({
      data: { phone: data.phone, language: "pt", verified: true, placementToken: data.token },
    });
    userId = user.id;
    const startResponse = await start(request(data));
    assert.equal(startResponse.status, 200);
    const { items } = await startResponse.json() as { items: { wordId: string; term: string; options: string[] }[] };
    assert.equal(items.length, 10);
    const answers = items.map((item) => {
      const word = words.find(({ id }) => id === item.wordId);
      assert.ok(word);
      assert.equal(item.term, word.term);
      assert.equal(new Set(item.options).size, 4);
      assert.ok(item.options.includes(word.translation));
      return { wordId: item.wordId, response: word.translation };
    });
    const submitResponse = await submit(request({ ...data, answers }));
    assert.equal(submitResponse.status, 200);
    const { knownCount, firstLessonSent } = await submitResponse.json();
    assert.equal(knownCount, items.length);
    assert.equal(firstLessonSent, true);
    console.log(`Portuguese seed and placement: ${words.length} items; all ${knownCount} answer keys accepted.`);

    const boaNoite = words.find(({ term }) => term === "boa noite");
    const noIdea = words.find(({ term }) => term === "não faço ideia");
    assert.ok(boaNoite && noIdea);
    assert.equal(boaNoite.translation, "good evening / good night");
    const { options, correctIndex } = buildOptions(noIdea, words);
    const result = await gradeAnswers("pt", [{
      type: "new", wordId: noIdea.id, prompt: "Meaning of não faço ideia?",
      answer: noIdea.translation, options, correctIndex,
    }], "no idea");
    assert.equal(result[0].correct, true);
    assert.match(prompts[0], /accept obrigado and obrigada/);
    assert.match(prompts[0], /"no idea" is correct when it translates the term/);
    await generateSentence("pt", boaNoite.term, boaNoite.translation);
    assert.match(prompts[1], /natural, everyday Brazilian Portuguese/);
    await generateSentence("es", "hola", "hello");
    assert.doesNotMatch(prompts[2], /Brazilian Portuguese/);
    await pickNextWords({ language: "pt", level: "beginner", performance: [], candidates: [boaNoite], count: 1 });
    assert.match(prompts[3], /Prioritize broadly useful Brazilian Portuguese/);
    await gradeSceneAnswer({
      language: "pt", scene: "You thank a friend. Muito ___.", term: "obrigado",
      translation: "thank you", userReply: "obrigada", includeHint: true,
    });
    assert.match(prompts[4], /accept obrigado and obrigada/);
    assert.match(prompts[4], /avó for avô/);
    const mau = words.find(({ term }) => term === "mau");
    assert.ok(mau);
    const { sentence } = await generateSceneQuiz({
      language: "pt", term: mau.term, translation: mau.translation, kind: mau.kind, level: "beginner",
    });
    assert.equal(sentence.replace("___", mau.term), "Ele está de mau humor.");
    assert.match(prompts[5], /natural, everyday Brazilian Portuguese/);
    assert.match(prompts[5], /unless the gloss explicitly labels the target as usage from Portugal/);
    assert.match(prompts[5], /natural form of the target fits the blank/);
    console.log("Portuguese lesson: vocabulary answer and prompt checks passed (OpenAI and WhatsApp stubbed).");
  } finally {
    if (userId) {
      await prisma.message.deleteMany({ where: { userId } });
      await prisma.card.deleteMany({ where: { userId } });
      await prisma.user.delete({ where: { id: userId } });
    }
    await prisma.$disconnect();
  }
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
