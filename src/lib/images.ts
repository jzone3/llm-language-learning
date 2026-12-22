import { createHash } from "node:crypto";
import OpenAI from "openai";
import { put } from "@vercel/blob";
import type { User, Word } from "@prisma/client";
import { prisma } from "./db";
import { sendWhatsAppImage } from "./whatsapp";

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const IMAGE_MODEL = process.env.OPENAI_IMAGE_MODEL ?? "gpt-image-1";
const SCENE_MODEL = process.env.OPENAI_IMAGE_SCENE_MODEL ?? "gpt-4.1-mini";
const IMAGE_SIZE = "1024x1024";

/** Bump to regenerate every cached illustration in a new look; older blobs are ignored. */
const IMAGE_STYLE = "sketch-v2";

export type ImageWord = Pick<Word, "term" | "translation" | "kind" | "language">;

/** What the picture shows: a short scene description and the watercolor wash that suits it. */
export type ImageScene = { scene: string; wash: string; nod: string | null };

/** Env kill-switch: `WORD_IMAGES=off` disables image generation and sending for everyone. */
export function wordImagesEnabled(): boolean {
  return (process.env.WORD_IMAGES ?? "on").toLowerCase() !== "off";
}

function plainScene(word: Pick<Word, "translation" | "kind">): ImageScene {
  const scene =
    word.kind === "word"
      ? `a clear, slightly playful picture of the concept "${word.translation}"`
      : `a tiny everyday scene in which someone would say "${word.translation}", with one or two simple people`;
  return { scene, wash: "pale sky-blue", nod: null };
}

const SCENE_SYSTEM = [
  "You art-direct one illustration per vocabulary item for a language-learning app.",
  "Start from the most obvious, simple picture of the meaning, the one a learner would guess in a second (e.g. happy: a big smiling face; house: a plain little house; to dance: one person dancing). Keep it to one subject or a tiny scene.",
  "Then, only where it fits naturally, add one subtle if-you-know-you-know pop-culture nod as a small detail: a signature outfit, prop, pose or background element. Pick either a super-classic reference almost everyone knows or something big in pop culture in the past 12 months (search the web to check what is current). A referenced person should look like them, drawn as a simple friendly caricature.",
  "The nod must never become the subject or change what the picture is about (a house lifted by balloons reads as floating, not house; a time-machine car reads as teleportation, not car). If in doubt, leave the nod out. Never make it mean, sexual or tragic.",
  "No text, letters, numbers, signs, logos or speech bubbles in the scene.",
  "Also pick the soft watercolor wash color that suits the scene (e.g. pale sky-blue, warm coral, icy teal, soft lavender, light green, sunny yellow).",
  'Reply with only a JSON object: {"scene": "<one or two plain sentences describing exactly what to draw>", "wash": "<color>", "nod": "<the reference, or null>"}',
].join(" ");

/** Ask an LLM (with web search for timely references) to design the scene; falls back to a plain scene. */
export async function designWordScene(word: Pick<Word, "translation" | "kind">): Promise<ImageScene> {
  try {
    const res = await openai.responses.create({
      model: SCENE_MODEL,
      tools: [{ type: "web_search", search_context_size: "low" }],
      instructions: SCENE_SYSTEM,
      input: `Meaning to illustrate (${word.kind}): "${word.translation}"`,
    });
    const json = res.output_text.match(/\{[\s\S]*\}/)?.[0];
    const parsed = JSON.parse(json ?? "{}") as Partial<ImageScene>;
    if (typeof parsed.scene !== "string" || !parsed.scene.trim()) throw new Error("scene missing");
    return {
      scene: parsed.scene.trim(),
      wash: typeof parsed.wash === "string" && parsed.wash.trim() ? parsed.wash.trim() : "pale sky-blue",
      nod: typeof parsed.nod === "string" && parsed.nod.trim() && parsed.nod !== "null" ? parsed.nod.trim() : null,
    };
  } catch (err) {
    console.error(`word image scene design failed for "${word.translation}", using a plain scene`, err);
    return plainScene(word);
  }
}

export function wordImagePrompt(scene: ImageScene): string {
  return [
    `A clean, confident pencil sketch of ${scene.scene.trim().replace(/[.\s]*$/, ".")}`,
    "Crisp dark graphite outlines that read clearly at phone size, minimal hatching only in the darkest areas, an occasional light watercolor tint on a key object.",
    `Behind the subject, a loose, irregular ${scene.wash} watercolor wash shaded around whatever is going on (not always a circle), with soft bleeding edges.`,
    "Pure flat white background everywhere else, no paper texture, no border. Simple, friendly sketchbook illustration: not photorealistic, not anime or manga (no big glossy eyes), faces kept simple, no detailed painted scenery. Centered, generous white space.",
    "Absolutely no text, letters, numbers, signs, logos, labels, speech bubbles, or captions anywhere in the image.",
  ].join(" ");
}

async function renderImage(prompt: string): Promise<{ data: Buffer; contentType: string }> {
  const isGptImage = IMAGE_MODEL.startsWith("gpt-image");
  const res = await openai.images.generate(
    isGptImage
      ? {
          model: IMAGE_MODEL,
          prompt,
          n: 1,
          size: IMAGE_SIZE,
          quality: "low",
          output_format: "jpeg",
          output_compression: 80,
        }
      : {
          model: IMAGE_MODEL,
          prompt,
          n: 1,
          size: IMAGE_SIZE,
          quality: "standard",
          response_format: "b64_json",
        }
  );
  const b64 = res.data?.[0]?.b64_json;
  if (!b64) throw new Error(`OpenAI image response had no b64_json (model ${IMAGE_MODEL})`);
  return {
    data: Buffer.from(b64, "base64"),
    contentType: isGptImage ? "image/jpeg" : "image/png",
  };
}

/**
 * Generate an illustration for a word with OpenAI Images. Returns the encoded bytes.
 * If the image model refuses a pop-culture scene (e.g. a copyrighted character), retries with a plain scene.
 */
/**
 * Ask a vision model whether a learner would guess the meaning from the picture alone, without
 * knowing the reference. Fails open (returns true) so a checker outage never blocks images.
 */
export async function imageShowsMeaning(
  image: { data: Buffer; contentType: string },
  word: Pick<Word, "translation" | "kind">
): Promise<boolean> {
  try {
    const res = await openai.responses.create({
      model: SCENE_MODEL,
      input: [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: `A language learner sees this picture next to a new vocabulary item. Without knowing any pop-culture reference in it, would they immediately read it as "${word.translation}" and not as something else? Reply with only a JSON object: {"clear": true|false, "reads_as": "<what it mostly looks like>"}`,
            },
            {
              type: "input_image",
              image_url: `data:${image.contentType};base64,${image.data.toString("base64")}`,
              detail: "low",
            },
          ],
        },
      ],
    });
    const parsed = JSON.parse(res.output_text.match(/\{[\s\S]*\}/)?.[0] ?? "{}") as { clear?: unknown; reads_as?: unknown };
    if (parsed.clear === false) {
      console.warn(`word image for "${word.translation}" reads as "${String(parsed.reads_as)}", redrawing plain`);
      return false;
    }
    return true;
  } catch (err) {
    console.error(`word image meaning check failed for "${word.translation}"`, err);
    return true;
  }
}

/**
 * Generate an illustration for a word with OpenAI Images. Returns the encoded bytes.
 * A scene with a pop-culture nod is redrawn plain if the image model refuses it (e.g. a
 * copyrighted character) or if the nod takes over and the picture no longer reads as the meaning.
 */
export async function generateWordImage(
  word: Pick<Word, "translation" | "kind">
): Promise<{ data: Buffer; contentType: string; scene: ImageScene }> {
  const scene = await designWordScene(word);
  if (scene.nod) {
    try {
      const image = await renderImage(wordImagePrompt(scene));
      if (await imageShowsMeaning(image, word)) return { ...image, scene };
    } catch (err) {
      if (!(err instanceof OpenAI.APIError) || err.status !== 400) throw err;
      console.warn(`word image for "${word.translation}" refused with nod "${scene.nod}", retrying plain`, err.message);
    }
  }
  const plain = scene.nod ? plainScene(word) : scene;
  return { ...(await renderImage(wordImagePrompt(plain))), scene: plain };
}

/** The first sense of a translation ("house / home" -> "house"), lowercased: the key a shared image is stored under. */
function primaryGloss(translation: string): string {
  return translation.split("/")[0].trim().toLowerCase();
}

/** Words in every language that share a meaning (same kind and first sense) share one illustration. */
function sameMeaning(word: Pick<Word, "translation" | "kind">) {
  const gloss = primaryGloss(word.translation);
  return {
    kind: word.kind,
    OR: [gloss, `${gloss}/`, `${gloss} /`].map((prefix, i) => ({
      translation: i === 0 ? { equals: prefix, mode: "insensitive" as const } : { startsWith: prefix, mode: "insensitive" as const },
    })),
  };
}

function isCurrentStyle(url: string | null | undefined): url is string {
  return Boolean(url?.includes(`/word-images/${IMAGE_STYLE}/`));
}

function meaningBlobPath(word: Pick<Word, "translation" | "kind">, ext: string): string {
  const key = `${word.kind}:${primaryGloss(word.translation)}`;
  const slug = key.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 10);
  return `word-images/${IMAGE_STYLE}/${slug}-${hash}.${ext}`;
}

/**
 * Return the cached public URL for a word's illustration, generating and uploading it to
 * Vercel Blob on first use. One image per meaning (first sense of the English translation + kind), shared by
 * every language and user.
 */
export async function getOrCreateWordImageUrl(word: Word): Promise<string> {
  if (isCurrentStyle(word.imageUrl)) return word.imageUrl;

  const fresh = await prisma.word.findUnique({ where: { id: word.id }, select: { imageUrl: true } });
  if (isCurrentStyle(fresh?.imageUrl)) return fresh.imageUrl;

  const shared = await prisma.word.findFirst({
    where: { ...sameMeaning(word), imageUrl: { contains: `/word-images/${IMAGE_STYLE}/` } },
    select: { imageUrl: true },
  });
  if (isCurrentStyle(shared?.imageUrl)) {
    await prisma.word.update({ where: { id: word.id }, data: { imageUrl: shared.imageUrl } });
    return shared.imageUrl;
  }

  const { data, contentType } = await generateWordImage(word);
  const ext = contentType === "image/png" ? "png" : "jpg";
  const blob = await put(meaningBlobPath(word, ext), data, {
    access: "public",
    contentType,
    addRandomSuffix: false,
    allowOverwrite: true,
  });
  await prisma.word.updateMany({ where: sameMeaning(word), data: { imageUrl: blob.url } });
  return blob.url;
}

/** One field per line: mixing RTL script with Latin on one line scrambles WhatsApp rendering. */
export function wordImageCaption(word: Pick<Word, "term" | "transliteration" | "translation">): string {
  return [word.term, word.transliteration, word.translation].filter((s): s is string => Boolean(s)).join("\n");
}

/**
 * Send a generated picture for each new word in today's lesson. Images are
 * generated in parallel; every failure is logged and swallowed so the text
 * lesson (already sent) is never affected.
 */
export async function sendNewWordImages(user: User, words: Word[]): Promise<void> {
  if (!wordImagesEnabled() || !user.wantsImages || words.length === 0) return;

  const urls = await Promise.all(
    words.map(async (w) => {
      try {
        return await getOrCreateWordImageUrl(w);
      } catch (err) {
        console.error(`word image generation failed for word ${w.id} (${w.term})`, err);
        return null;
      }
    })
  );

  for (let i = 0; i < words.length; i++) {
    const imageUrl = urls[i];
    if (!imageUrl) continue;
    try {
      await sendWhatsAppImage({
        userId: user.id,
        to: user.phone,
        imageUrl,
        caption: wordImageCaption(words[i]),
        kind: "word_image",
      });
    } catch (err) {
      console.error(`word image send failed for user ${user.id}, word ${words[i].id}`, err);
    }
  }
}
