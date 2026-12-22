// Run after seeding a local database: npx tsx --env-file=.env scripts/smoke-russian-curriculum.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { NextRequest } from "next/server";
import { prisma } from "../src/lib/db";
import { POST as startPlacement } from "../src/app/api/placement/start/route";

async function main() {
  const databaseUrl = new URL(process.env.DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(databaseUrl.hostname), "Use a local test database.");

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
      const example = prompts.length === 1
        ? { sentence: "Я ем суп.", sentence_en: "I'm eating soup.", reading: "Ya yem sup." }
        : { sentence: "Como sopa.", sentence_en: "I'm eating soup." };
      return Response.json({ choices: [{ message: { content: JSON.stringify(example) } }] });
    };
    try {
      const { generateSentence } = await import("../src/lib/llm");
      await generateSentence("ru", "есть (о еде)", "to eat");
      await generateSentence("es", "comer", "to eat");
      assert.match(prompts[0], /sense labels.*idiomatic Russian.*inflecting naturally.*ё/);
      assert.doesNotMatch(prompts[1], /sense labels|Russian|ё/);
      console.log("Example-generation request: Russian-only sense, grammar, and ё guidance sent (OpenAI stubbed).");
    } finally {
      globalThis.fetch = originalFetch;
    }
  } finally {
    await prisma.user.delete({ where: { id: user.id } });
  }
}

main().finally(() => prisma.$disconnect());
