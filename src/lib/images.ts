import { createHash } from "node:crypto";
import OpenAI, { toFile } from "openai";
import { put } from "@vercel/blob";
import type { User, Word } from "@prisma/client";
import { prisma } from "./db";
import { sendWhatsAppImage } from "./whatsapp";
import { IMAGE_HINTS } from "./image-hints";
import { siteUrl } from "./site";
import BUNDLED_IMAGES from "./word-image-set.json";

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

/** `openai` (default) or `gemini` draws and edits the pictures; scene design and review always use OpenAI. */
const IMAGE_PROVIDER = process.env.IMAGE_PROVIDER === "gemini" ? "gemini" : "openai";
const IMAGE_MODEL = process.env.OPENAI_IMAGE_MODEL ?? "gpt-image-2.6-flare";
const GEMINI_IMAGE_MODEL = process.env.GEMINI_IMAGE_MODEL ?? "gemini-3-pro-image";
const SCENE_MODEL = process.env.OPENAI_IMAGE_SCENE_MODEL ?? "gpt-5.5";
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
  "Then, only where it fits naturally, add one if-you-know-you-know pop-culture nod: a signature outfit, prop, pose or moment. The nod must be an iconic moment that is itself about this meaning, so the joke lands the second you get it (money: the Breaking Bad storage-unit cash pile; to dance: the Pulp Fiction twist or Elaine's dance from Seinfeld). A random prop from a show (a donut, a couch) is not a nod; if no iconic moment fits the meaning, use none. When the iconic moment itself shows the meaning plainly (the storage-unit cash pile is a big pile of money; the twist is two people dancing), draw that moment as the whole picture, large and recognizable, not as a small background detail. Otherwise keep the nod a small, clearly drawn detail.",
  "Only household-name references nearly every adult knows: famous classic movies (e.g. Titanic, The Wizard of Oz, Star Wars, Jaws, Pulp Fiction, Home Alone), classic TV shows (e.g. Seinfeld, Breaking Bad, Drake & Josh), or the very biggest pop-culture moment of the past 12 months (search the web to check what is current). Never niche or cult picks (e.g. Office Space, Twin Peaks) and no Simpsons. A referenced person should look like them, drawn as a simple friendly caricature.",
  "The nod must never change what the picture is about (a house lifted by balloons reads as floating, not house; a time-machine car reads as teleportation, not car). If in doubt, leave the nod out. Never make it mean, sexual or tragic.",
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
      input: [
        `Meaning to illustrate (${word.kind}): "${word.translation}"`,
        IMAGE_HINTS[meaningGloss(word.translation)] ? `Art direction from the owner, follow it: ${IMAGE_HINTS[meaningGloss(word.translation)]}` : "",
      ].join("\n"),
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

/** The house look every pass enforces: gray graphite linework, one watercolor wash, white background, glanceable. */
function styleRules(wash: string): string {
  return [
    "Clean, confident pencil sketch: crisp dark gray graphite outlines that read clearly at phone size, minimal hatching only in the darkest areas.",
    `All linework and shading in gray graphite; the only color is one loose, irregular ${wash} watercolor wash behind the subject, shaded around whatever is going on (not always a circle), with soft bleeding edges.`,
    "Pure flat white background everywhere else, no paper texture, no border.",
    "Glanceable: one main subject, as few details as possible, generous white space. Not photorealistic, not anime or manga, simple faces.",
    "Absolutely no text, letters, numbers, signs, logos, labels, speech bubbles, or captions anywhere in the image.",
  ].join(" ");
}

export function wordImagePrompt(scene: ImageScene): string {
  return `A pencil sketch of ${scene.scene.trim().replace(/[.\s]*$/, ".")} ${styleRules(scene.wash)}`;
}

type Image = { data: Buffer; contentType: string };

/** The image model declined the prompt (e.g. a copyrighted character). */
class ImageRefusedError extends Error {}

async function openaiImage(prompt: string, source?: Image): Promise<Image> {
  const isGptImage = IMAGE_MODEL.startsWith("gpt-image");
  const params = isGptImage
    ? { model: IMAGE_MODEL, prompt, n: 1, size: IMAGE_SIZE, quality: "medium", output_format: "jpeg", output_compression: 80 } as const
    : { model: IMAGE_MODEL, prompt, n: 1, size: IMAGE_SIZE, quality: "standard", response_format: "b64_json" } as const;
  try {
    const res = source
      ? await openai.images.edit({
          ...params,
          quality: "medium",
          image: await toFile(source.data, source.contentType === "image/png" ? "word.png" : "word.jpg", { type: source.contentType }),
        })
      : await openai.images.generate(params);
    const b64 = res.data?.[0]?.b64_json;
    if (!b64) throw new Error(`OpenAI image response had no b64_json (model ${IMAGE_MODEL})`);
    return { data: Buffer.from(b64, "base64"), contentType: isGptImage || source ? "image/jpeg" : "image/png" };
  } catch (err) {
    if (err instanceof OpenAI.APIError && err.status === 400) throw new ImageRefusedError(err.message);
    throw err;
  }
}

async function geminiImage(prompt: string, source?: Image): Promise<Image> {
  const parts: object[] = [{ text: prompt }];
  if (source) parts.push({ inline_data: { mime_type: source.contentType, data: source.data.toString("base64") } });
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_IMAGE_MODEL}:generateContent`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY ?? "" },
    body: JSON.stringify({
      contents: [{ parts }],
      generationConfig: { responseModalities: ["IMAGE"], imageConfig: { aspectRatio: "1:1" } },
    }),
  });
  if (!res.ok) throw new Error(`Gemini image ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = (await res.json()) as {
    candidates?: { finishReason?: string; content?: { parts?: { inlineData?: { mimeType: string; data: string } }[] } }[];
  };
  const image = body.candidates?.[0]?.content?.parts?.find((p) => p.inlineData)?.inlineData;
  if (!image) throw new ImageRefusedError(`Gemini returned no image (${body.candidates?.[0]?.finishReason ?? "no candidates"})`);
  return { data: Buffer.from(image.data, "base64"), contentType: image.mimeType };
}

/** Draw from a prompt, or edit `source` when given. */
function drawImage(prompt: string, source?: Image): Promise<Image> {
  return IMAGE_PROVIDER === "gemini" ? geminiImage(prompt, source) : openaiImage(prompt, source);
}

const canEdit = () => IMAGE_PROVIDER === "gemini" || IMAGE_MODEL.startsWith("gpt-image");

/** What a review asks: pass 1 is about extra detail and the house style, pass 2 about the meaning. */
export type ReviewFocus = "simplify" | "meaning";
/** `dropNod` is true only when the nod itself makes the picture read as a different word. */
export type ImageReview = { ok: boolean; fix: string | null; dropNod: boolean };

const REVIEW_QUESTIONS: Record<ReviewFocus, string> = {
  simplify:
    "Our house style is a glanceable gray pencil sketch: gray graphite linework only, one loose watercolor wash as the only color, pure white background, one main subject, no background scenery, no anime look, no text. The one loose watercolor wash behind the subject is required, whatever its color: never flag it or ask to remove it. Does this picture break that style: a second color besides that wash, a filled-in background or scenery, clutter that crowds the subject, an anime look, or text? Do not flag props, expressions or details that add character or carry a reference; keep the picture as rich as it is and only flag real style breaks.",
  meaning:
    "Ignoring any pop-culture reference, is it obvious at a glance that it shows that meaning and not some other word? Is anything distracting enough to make a learner guess a different word? A recognizable person, costume or prop that is the nod is not a problem just because a learner might not get the reference.",
};

/** A vision model reviews the image; `ok` is false only when it names a real problem, with a one-line fix. */
export async function reviewWordImage(
  image: Image,
  word: Pick<Word, "translation">,
  focus: ReviewFocus,
  nod: string | null = null
): Promise<ImageReview> {
  try {
    const res = await openai.responses.create({
      model: SCENE_MODEL,
      input: [
        {
          role: "user",
          content: [
            {
              type: "input_text",
              text: [
                `A language learner sees this picture next to a new vocabulary item meaning "${word.translation}".`,
                REVIEW_QUESTIONS[focus],
                nod
                  ? `It hides a deliberate nod to ${nod}. Keep it and the setting that makes it recognizable: never suggest removing, shrinking or replacing any part of it unless the nod itself makes the picture read as a different word (a house lifted by balloons reads as floating, not house); only then set dropNod to true.`
                  : "",
                "A fix may only change or remove the one thing that is broken: it must never add anything new (no extra objects, people, animals, props or scenery), never remove the main subject or a detail that shows the meaning, and never add text, letters, numbers, labels or symbols like X marks or arrows. If the only fix you can think of would add something, set ok to true.",
                'Reply with only a JSON object: {"ok": true|false, "fix": "<one short edit instruction that fixes the problem, or null>", "dropNod": true|false}',
              ].join(" "),
            },
            { type: "input_image", image_url: `data:${image.contentType};base64,${image.data.toString("base64")}`, detail: "low" },
          ],
        },
      ],
    });
    const parsed = JSON.parse(res.output_text.match(/\{[\s\S]*\}/)?.[0] ?? "{}") as { ok?: unknown; fix?: unknown; dropNod?: unknown };
    const fix = typeof parsed.fix === "string" && parsed.fix.trim() && parsed.fix !== "null" ? parsed.fix.trim() : null;
    return { ok: parsed.ok !== false, fix, dropNod: parsed.dropNod === true };
  } catch (err) {
    console.error(`word image review failed for "${word.translation}"`, err);
    return { ok: true, fix: null, dropNod: false };
  }
}

/**
 * One review-then-fix pass: the image is only edited when the review finds a problem,
 * so a picture that already works is kept exactly as drawn. A failed edit keeps the previous image.
 */
export async function reviewPass(image: Image, word: Pick<Word, "translation">, scene: ImageScene, focus: ReviewFocus) {
  const review = await reviewWordImage(image, word, focus, scene.nod);
  if (review.ok) return { image, review };
  const fix =
    review.fix ??
    (focus === "simplify"
      ? "Turn any colored linework or fills outside the wash into gray graphite and clear any filled-in background."
      : `Remove whatever distracts from "${word.translation}".`);
  const ownerNod = Boolean(IMAGE_HINTS[meaningGloss(word.translation)]);
  const keepNod = scene.nod && (ownerNod || !review.dropNod) ? ` Keep the ${scene.nod} nod as it is.` : "";
  try {
    const edited = await drawImage(`Edit this illustration of "${word.translation}": ${fix}${keepNod} Do not add anything new. Keep everything else exactly as it is. ${styleRules(scene.wash)}`, image);
    return { image: edited, review };
  } catch (err) {
    console.warn(`word image ${focus} fix failed for "${word.translation}", keeping the previous image`, err);
    return { image, review };
  }
}

/**
 * Generate an illustration for a word: design a scene and draw it, then
 * pass 1 checks for extra detail or off-style color and edits only if needed, and
 * pass 2 checks the meaning is obvious and nothing distracts, editing only if needed.
 * A scene with a pop-culture nod is redrawn plain if the image model refuses it (e.g. a copyrighted character).
 */
export async function generateWordImage(
  word: Pick<Word, "translation" | "kind">
): Promise<Image & { scene: ImageScene; reviews: ImageReview[]; draft: Image }> {
  word = { ...word, translation: word.translation.replace(REGISTER_NOTE, "").trim() };
  let scene = await designWordScene(word);
  let image: Image;
  try {
    image = await drawImage(wordImagePrompt(scene));
  } catch (err) {
    if (!scene.nod || !(err instanceof ImageRefusedError)) throw err;
    console.warn(`word image for "${word.translation}" refused with nod "${scene.nod}", retrying plain`, err.message);
    scene = plainScene(word);
    image = await drawImage(wordImagePrompt(scene));
  }
  const draft = image;
  if (!canEdit()) return { ...image, scene, reviews: [], draft };

  const reviews: ImageReview[] = [];
  for (const focus of ["simplify", "meaning"] as const) {
    const pass = await reviewPass(image, word, scene, focus);
    image = pass.image;
    reviews.push(pass.review);
  }
  return { ...image, scene, reviews, draft };
}

/** The first sense of a translation ("house / home" -> "house"), lowercased: the key a shared image is stored under. */
/** Register and literal notes that don't change what the picture should show, e.g. "money (slang, lit. coal)". */
const REGISTER_NOTE = /\s*\([^)]*\b(?:slang|informal|formal|casual|polite|colloquial|vulgar|lit\.|masculine|feminine|regional)\b[^)]*\)/gi;

/**
 * The meaning a picture shows: the first sense of the English translation, without register notes,
 * so "money", "money (slang)" and "money (slang, lit. coal)" share one picture in every language.
 */
export function meaningGloss(translation: string): string {
  return translation.replace(REGISTER_NOTE, "").split("/")[0].trim().toLowerCase().replace(/!+$/, "").trim();
}

/** Ids of the words in every language that share this word's meaning (and so its picture). */
async function sameMeaningIds(word: Pick<Word, "translation">): Promise<string[]> {
  const gloss = meaningGloss(word.translation);
  const all = await prisma.word.findMany({ select: { id: true, translation: true } });
  return all.filter((w) => meaningGloss(w.translation) === gloss).map((w) => w.id);
}

function isCurrentStyle(url: string | null | undefined): url is string {
  return Boolean(url?.includes(`/word-images/${IMAGE_STYLE}/`));
}

/** Where a meaning's picture lives, both in the bundled set under `public/` and in Blob. */
export function meaningImagePath(word: Pick<Word, "translation">, ext = "jpg"): string {
  const key = meaningGloss(word.translation);
  const slug = key.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "meaning";
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 10);
  return `word-images/${IMAGE_STYLE}/${slug}-${hash}.${ext}`;
}

/** Reviewed pictures committed under `public/` (see scripts/word-images-offline.ts bundle). */
export const BUNDLED_IMAGE_PATHS = new Set<string>(BUNDLED_IMAGES);

function bundledImageUrl(word: Pick<Word, "translation">): string | null {
  const path = meaningImagePath(word);
  return BUNDLED_IMAGE_PATHS.has(path) ? new URL(`/${path}`, siteUrl()).toString() : null;
}

/**
 * Return the cached public URL for a word's illustration, generating and uploading it to
 * Vercel Blob on first use. One image per meaning (`meaningGloss`), shared by
 * every language and user.
 */
export async function getOrCreateWordImageUrl(word: Word): Promise<string> {
  const bundled = bundledImageUrl(word);
  if (bundled) return bundled;
  if (isCurrentStyle(word.imageUrl)) return word.imageUrl;

  const fresh = await prisma.word.findUnique({ where: { id: word.id }, select: { imageUrl: true } });
  if (isCurrentStyle(fresh?.imageUrl)) return fresh.imageUrl;

  const shared = await prisma.word.findFirst({
    where: { id: { in: await sameMeaningIds(word) }, imageUrl: { contains: `/word-images/${IMAGE_STYLE}/` } },
    select: { imageUrl: true },
  });
  if (isCurrentStyle(shared?.imageUrl)) {
    await prisma.word.update({ where: { id: word.id }, data: { imageUrl: shared.imageUrl } });
    return shared.imageUrl;
  }

  return storeWordImage(word, await generateWordImage(word));
}

/** Upload an illustration for a meaning and point every language's word with that meaning at it. */
export async function storeWordImage(word: Pick<Word, "translation" | "kind">, { data, contentType }: Image): Promise<string> {
  const ext = contentType === "image/png" ? "png" : "jpg";
  const blob = await put(meaningImagePath(word, ext), data, {
    access: "public",
    contentType,
    addRandomSuffix: false,
    allowOverwrite: true,
  });
  await prisma.word.updateMany({ where: { id: { in: await sameMeaningIds(word) } }, data: { imageUrl: blob.url } });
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
