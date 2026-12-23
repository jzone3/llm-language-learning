// Draw every curriculum meaning to a local folder for review, then commit the approved set to the repo:
//   npx tsx scripts/word-images-offline.ts draw <dir>    # real pipeline, writes <dir>/img/<id>.jpg + <dir>/results.json; no Blob or DB writes
//   npx tsx scripts/word-images-offline.ts bundle <dir>  # copies each reviewed image to public/word-images/ and lists it in src/lib/word-image-set.json
// Re-running `draw` skips ids already drawn; delete an image to redraw it.
import fs from "node:fs";
import { prisma } from "../src/lib/db";
import { generateWordImage, meaningGloss, meaningImagePath } from "../src/lib/images";

type Meaning = { id: string; kind: string; translation: string; words: string[] };
const LANGS = ["es", "fr", "it", "pt", "de", "ru", "he", "ja", "ko", "zh"];

async function meanings(): Promise<Meaning[]> {
  const ws = await prisma.word.findMany({ orderBy: { rank: "asc" } });
  ws.sort((a, b) => LANGS.indexOf(a.language) - LANGS.indexOf(b.language) || a.rank - b.rank);
  const byMeaning = new Map<string, Omit<Meaning, "id">>();
  for (const w of ws) {
    const key = meaningGloss(w.translation);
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

function bundle(dir: string) {
  const results = JSON.parse(fs.readFileSync(`${dir}/results.json`, "utf8")) as Record<string, Meaning>;
  const paths = new Set<string>();
  for (const [id, m] of Object.entries(results)) {
    const path = meaningImagePath(m);
    if (paths.has(path)) throw new Error(`two images for one meaning: ${m.translation}`);
    paths.add(path);
    fs.mkdirSync(`public/${path.replace(/[^/]+$/, "")}`, { recursive: true });
    fs.copyFileSync(`${dir}/img/${id}.jpg`, `public/${path}`);
  }
  fs.writeFileSync("src/lib/word-image-set.json", JSON.stringify([...paths].sort(), null, 1) + "\n");
  console.log(`bundled ${paths.size} images`);
}

async function main() {
  const [cmd, dir] = process.argv.slice(2);
  if (!dir || (cmd !== "draw" && cmd !== "bundle")) throw new Error("usage: word-images-offline.ts draw|bundle <dir>");
  if (cmd === "draw") await draw(dir);
  else bundle(dir);
  await prisma.$disconnect();
}
main();
