// Draw every curriculum meaning to a local folder for review, then upload the approved set:
//   npx tsx scripts/word-images-offline.ts draw <dir>    # real pipeline, writes <dir>/img/<id>.jpg + <dir>/results.json; no Blob or DB writes
//   npx tsx scripts/word-images-offline.ts upload <dir>  # uploads each reviewed image to Blob and sets imageUrl on every word with that meaning
// Re-running `draw` skips ids already drawn; delete an image to redraw it.
import fs from "node:fs";
import { prisma } from "../src/lib/db";
import { generateWordImage, storeWordImage } from "../src/lib/images";

type Meaning = { id: string; kind: string; translation: string; words: string[] };
const LANGS = ["es", "fr", "it", "pt", "de", "ru", "he", "ja", "ko", "zh"];
const gloss = (t: string) => t.split("/")[0].trim().toLowerCase();

async function meanings(): Promise<Meaning[]> {
  const ws = await prisma.word.findMany({ orderBy: { rank: "asc" } });
  ws.sort((a, b) => LANGS.indexOf(a.language) - LANGS.indexOf(b.language) || a.rank - b.rank);
  const byMeaning = new Map<string, Omit<Meaning, "id">>();
  for (const w of ws) {
    const key = `${w.kind}|${gloss(w.translation)}`;
    if (!byMeaning.has(key)) byMeaning.set(key, { kind: w.kind, translation: w.translation, words: [] });
    byMeaning.get(key)!.words.push(`${w.language}:${w.term}`);
  }
  return [...byMeaning.values()].map((m, i) => ({ id: String(i + 1).padStart(3, "0"), ...m }));
}

async function draw(dir: string) {
  fs.mkdirSync(`${dir}/img`, { recursive: true });
  const resultsFile = `${dir}/results.json`;
  const results: Record<string, unknown> = fs.existsSync(resultsFile) ? JSON.parse(fs.readFileSync(resultsFile, "utf8")) : {};
  const queue = (await meanings()).filter((m) => !fs.existsSync(`${dir}/img/${m.id}.jpg`));
  const worker = async () => {
    for (let m = queue.shift(); m; m = queue.shift()) {
      try {
        const image = await generateWordImage(m);
        fs.writeFileSync(`${dir}/img/${m.id}.jpg`, image.data);
        results[m.id] = { ...m, scene: image.scene, reviews: image.reviews };
        fs.writeFileSync(resultsFile, JSON.stringify(results, null, 1));
        console.log(m.id, m.translation, "|", image.scene.nod, "|", image.reviews.map((r) => (r.ok ? "ok" : "fixed")).join(","));
      } catch (err) {
        console.error(m.id, m.translation, "failed", err);
      }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
}

async function upload(dir: string) {
  const results = JSON.parse(fs.readFileSync(`${dir}/results.json`, "utf8")) as Record<string, Meaning>;
  for (const [id, m] of Object.entries(results)) {
    const url = await storeWordImage(m, { data: fs.readFileSync(`${dir}/img/${id}.jpg`), contentType: "image/jpeg" });
    console.log(id, m.translation, url);
  }
}

async function main() {
  const [cmd, dir] = process.argv.slice(2);
  if (!dir || (cmd !== "draw" && cmd !== "upload")) throw new Error("usage: word-images-offline.ts draw|upload <dir>");
  await (cmd === "draw" ? draw(dir) : upload(dir));
  await prisma.$disconnect();
}
main();
