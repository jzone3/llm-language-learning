// Pre-generate lesson images so learners never wait on the pipeline:
//   npx tsx scripts/generate-word-images.ts [language=es] [limit=30]
// Walks the curriculum in rank order; meanings already drawn (in any language) are reused, not redrawn.
import { prisma } from "../src/lib/db";
import { getOrCreateWordImageUrl } from "../src/lib/images";

async function main() {
  const [language = "es", limit = "30"] = process.argv.slice(2);
  const words = await prisma.word.findMany({ where: { language }, orderBy: { rank: "asc" }, take: Number(limit) });
  const queue = [...words];
  const worker = async () => {
    for (let word = queue.shift(); word; word = queue.shift()) {
      try {
        console.log(`${word.rank}. ${word.term} = ${word.translation}: ${await getOrCreateWordImageUrl(word)}`);
      } catch (err) {
        console.error(`${word.rank}. ${word.term} failed`, err);
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  await prisma.$disconnect();
}
main();
