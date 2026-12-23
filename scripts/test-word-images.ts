// Run against a local Postgres seeded with prisma/seed.ts: DATABASE_URL=... npx tsx scripts/test-word-images.ts
// Fakes OpenAI and Vercel Blob with a local server; checks style-B prompts, cross-language sharing and fallbacks.
import http from "node:http";

const calls = { responses: 0, images: 0, edits: [] as string[], blobs: [] as string[], prompts: [] as string[] };
let sceneMode: "nod" | "refuse" | "fail" | "takeover" | "nodtakeover" = "nod";
let checks = 0;

const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const url = new URL(req.url!, "http://x");
    if (url.pathname.endsWith("/responses")) {
      if (body.includes("input_image")) {
        checks++;
        const ok = !sceneMode.endsWith("takeover");
        const review = { ok, fix: ok ? null : "remove the balloons", dropNod: sceneMode === "nodtakeover" };
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ id: "c", object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(review), annotations: [] }] }] }));
      }
      calls.responses++;
      if (sceneMode === "fail") { res.writeHead(500); return res.end("{}"); }
      const scene = sceneMode === "refuse"
        ? { scene: "NOD_REFUSE a beagle asleep on a red doghouse", wash: "soft lavender", nod: "Snoopy" }
        : { scene: "a huge pile of cash in a storage unit", wash: "light green", nod: "Breaking Bad" };
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ id: "r", object: "response", status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "```json\n" + JSON.stringify(scene) + "\n```", annotations: [] }] }] }));
    }
    if (url.pathname.endsWith("/images/edits")) {
      calls.edits.push(body.match(/name="prompt"\r\n\r\n([^\r]*)/)?.[1] ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ created: 1, data: [{ b64_json: Buffer.from("editedjpeg").toString("base64") }] }));
    }
    if (url.pathname.endsWith("/images/generations")) {
      calls.images++;
      const prompt = JSON.parse(body).prompt as string;
      calls.prompts.push(prompt);
      if (prompt.includes("NOD_REFUSE")) {
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { message: "Your request was rejected by the safety system.", type: "image_generation_user_error", code: "moderation_blocked" } }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ created: 1, data: [{ b64_json: Buffer.from("fakejpeg").toString("base64") }] }));
    }
    // Vercel Blob put
    const pathname = url.searchParams.get("pathname") ?? url.pathname.slice(1);
    calls.blobs.push(pathname);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ url: `https://blob.test/${pathname}`, downloadUrl: `https://blob.test/${pathname}`, pathname, contentType: "image/jpeg", contentDisposition: "inline" }));
  });
});

async function main() {
  await new Promise<void>((r) => server.listen(4555, r));
  process.env.OPENAI_BASE_URL = "http://localhost:4555/v1";
  process.env.OPENAI_API_KEY = "test";
  process.env.VERCEL_BLOB_API_URL = "http://localhost:4555";
  process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_store_test";
  const { getOrCreateWordImageUrl, meaningGloss, meaningImagePath, BUNDLED_IMAGE_PATHS } = await import("../src/lib/images");
  const { prisma } = await import("../src/lib/db");
  const check = (ok: boolean, msg: string) => { console.log(`${ok ? "PASS" : "FAIL"} ${msg}`); if (!ok) process.exitCode = 1; };

  BUNDLED_IMAGE_PATHS.clear(); // exercise the live draw path; the committed set is checked at the end
  await prisma.word.updateMany({ data: { imageUrl: null } });
  const money = (await prisma.word.findMany({ where: { translation: { startsWith: "money", mode: "insensitive" } } })).filter((w) => meaningGloss(w.translation) === "money");
  console.log(`"money" words: ${money.map((w) => `${w.language}:${w.translation}`).join(", ")}`);
  check(money.some((w) => w.translation === "money (slang, lit. coal)"), "register notes don't split a meaning ('money (slang, lit. coal)' is money)");
  // one language has an old tldraw-style image cached
  await prisma.word.update({ where: { id: money[1].id }, data: { imageUrl: "https://blob.test/word-images/de/old.jpg" } });

  const url1 = await getOrCreateWordImageUrl(money[0]);
  check(calls.responses === 1 && calls.images === 1 && calls.blobs.length === 1, `first language generates once (responses=${calls.responses}, images=${calls.images}, blobs=${calls.blobs.length})`);
  check(url1.includes("/word-images/sketch-v2/money-"), `blob keyed by meaning: ${url1}`);
  check(calls.prompts[0].includes("pile of cash") && calls.prompts[0].includes("light green watercolor wash"), "prompt uses designed scene and wash");
  check(checks === 2 && calls.edits.length === 0, "both review passes run; a clean review keeps the draw untouched");
  const after = await prisma.word.findMany({ where: { id: { in: money.map((w) => w.id) } } });
  check(after.every((w) => w.imageUrl === url1), "every language's 'money' word now shares the URL (old style replaced)");
  for (const w of after) await getOrCreateWordImageUrl(w);
  check(calls.images === 1 && calls.responses === 1, "other languages reuse it without new calls");

  // reuse when only one row cached: clear the others, then ask for another language
  await prisma.word.updateMany({ where: { id: { in: money.slice(1).map((w) => w.id) } }, data: { imageUrl: null } });
  const w2 = (await prisma.word.findUnique({ where: { id: money[2].id } }))!;
  const url2 = await getOrCreateWordImageUrl(w2);
  check(url2 === url1 && calls.images === 1, "uncached language picks up the shared image from another language");

  sceneMode = "refuse";
  const sleep = await prisma.word.findFirstOrThrow({ where: { language: "es", translation: "to sleep" } });
  const url3 = await getOrCreateWordImageUrl(sleep);
  check(calls.images === 3 && !calls.prompts[2].includes("NOD_REFUSE") && calls.prompts[2].includes("pale sky-blue"), "refused nod retries with a plain scene");
  check(url3.includes("/word-images/sketch-v2/to-sleep-"), `refusal path still stores image: ${url3}`);

  sceneMode = "fail";
  const coffee = await prisma.word.findFirstOrThrow({ where: { language: "es", translation: "coffee" } });
  const before = calls.images;
  await getOrCreateWordImageUrl(coffee);
  check(calls.images === before + 1 && calls.prompts.at(-1)!.includes('the concept "coffee"'), "scene-design failure falls back to plain scene");

  check(checks === 6 && calls.edits.length === 0, `every image gets both reviews, no needless edits (checks=${checks}, edits=${calls.edits.length})`);

  sceneMode = "takeover";
  const house = await prisma.word.findFirstOrThrow({ where: { language: "es", translation: "house / home" } });
  const n = calls.images;
  const houseUrl = await getOrCreateWordImageUrl(house);
  check(calls.images === n + 1 && calls.edits.length === 2 && calls.edits.every((e) => e.startsWith('Edit this illustration of "house / home": remove the balloons')), "each review that finds a problem runs its fix edit");
  check(calls.edits.every((e) => e.includes("Keep the Breaking Bad nod as it is.")), "fix edits keep the nod unless the review says it changes the word");
  const fr = await prisma.word.findFirstOrThrow({ where: { language: "fr", translation: "house" } });
  check(fr.imageUrl === houseUrl && houseUrl.includes("/sketch-v2/house-"), "'house' (fr) shares the 'house / home' (es) image");

  sceneMode = "nodtakeover";
  const water = await prisma.word.findFirstOrThrow({ where: { language: "es", translation: "water" } });
  await getOrCreateWordImageUrl(water);
  check(calls.edits.length === 4 && !calls.edits.at(-1)!.includes("Keep the Breaking Bad nod"), "a nod that changes the word may be removed");

  const hello = await prisma.word.findFirstOrThrow({ where: { language: "es", translation: "hello" } });
  BUNDLED_IMAGE_PATHS.add(meaningImagePath(hello));
  const before2 = calls.images;
  const helloUrl = await getOrCreateWordImageUrl(hello);
  check(helloUrl.endsWith(`/${meaningImagePath(hello)}`) && helloUrl.startsWith("http") && calls.images === before2, `a meaning in the committed set uses it without drawing: ${helloUrl}`);

  await prisma.$disconnect();
  server.close();
}
main();
