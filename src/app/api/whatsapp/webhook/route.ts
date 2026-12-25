import { NextRequest } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/db";
import { findPendingQuiz, handleReply, parseQuizItems } from "@/lib/engine";
import { picturesOn, sendWithPicture } from "@/lib/images";
import { sendWhatsApp, fetchWhatsAppMedia, maskPhone, validateWebhookSignature } from "@/lib/whatsapp";
import { transcribeAudio, transcriptionPrompt } from "@/lib/llm";

// Drawing a question's picture when none is stored yet needs headroom.
export const maxDuration = 60;

/** Meta webhook verification handshake. */
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  if (
    params.get("hub.mode") === "subscribe" &&
    params.get("hub.verify_token") === process.env.WHATSAPP_VERIFY_TOKEN
  ) {
    return new Response(params.get("hub.challenge") ?? "", { status: 200 });
  }
  return new Response("Forbidden", { status: 403 });
}

type InboundMessage = {
  from: string; // digits, no +
  id: string;
  type: string;
  text?: { body: string };
  audio?: { id: string; mime_type?: string };
};

type StatusUpdate = {
  id: string;
  status: string; // sent | delivered | read | failed
  recipient_id?: string;
  errors?: { code: number; title?: string; message?: string; error_data?: { details?: string } }[];
};

type ChangeValue = { messages?: InboundMessage[]; statuses?: StatusUpdate[] };

/** Message types a learner might send as an answer that we can't read; reactions etc. are ignored silently. */
const UNREADABLE_TYPES = new Set(["image", "video", "document", "sticker", "location", "contacts", "unsupported"]);

export async function POST(request: NextRequest) {
  const raw = await request.text();

  if (process.env.NODE_ENV === "production") {
    if (!validateWebhookSignature(raw, request.headers.get("x-hub-signature-256"))) {
      return new Response("Invalid signature", { status: 403 });
    }
  }

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return new Response("Bad request", { status: 400 });
  }

  const entries = (payload as { entry?: { changes?: { value?: ChangeValue }[] }[] }).entry ?? [];
  for (const entry of entries) {
    for (const change of entry.changes ?? []) {
      for (const status of change.value?.statuses ?? []) {
        const entry = { messageId: status.id, recipient: maskPhone(status.recipient_id ?? "") };
        if (status.status === "failed") console.error("whatsapp delivery failed", { ...entry, errors: status.errors });
        else console.log("whatsapp delivery status", { ...entry, status: status.status });
      }
      for (const message of change.value?.messages ?? []) {
        try {
          await handleInbound(message);
        } catch (err) {
          console.error("webhook message handling failed", err);
        }
      }
    }
  }

  // Always 200 so Meta doesn't retry-storm; failures are logged above.
  return new Response("OK", { status: 200 });
}

async function handleInbound(message: InboundMessage) {
  const phone = `+${message.from}`;
  const user = await prisma.user.findUnique({ where: { phone } });
  console.log("whatsapp inbound", { from: maskPhone(phone), type: message.type, messageId: message.id, userId: user?.id ?? null });
  if (!user) return;

  let body = message.type === "text" ? (message.text?.body ?? "").trim() : "";

  // Meta redelivers a message when it doesn't get a timely 200. Inserting the inbound row first
  // claims the wamid (unique), so a redelivery — even a concurrent one — is a no-op from here on.
  let inbound: { id: string };
  try {
    inbound = await prisma.message.create({
      data: { userId: user.id, direction: "in", kind: message.type === "text" || message.type === "audio" ? "reply" : message.type, body, waMessageId: message.id },
      select: { id: true },
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") return;
    throw err;
  }

  if (UNREADABLE_TYPES.has(message.type)) {
    await reply(user.id, phone, "I can only read text or a voice note — reply with your answers that way. 🎙️");
    return;
  }

  // Voice-note reply: transcribe, then grade the transcript like a text answer.
  if (!body && message.type === "audio" && message.audio?.id) {
    try {
      const [media, pending] = await Promise.all([fetchWhatsAppMedia(message.audio.id), findPendingQuiz(user.id)]);
      const prompt = pending?.quizItems ? transcriptionPrompt(user.language, parseQuizItems(pending.quizItems)) : undefined;
      body = await transcribeAudio(media.data, media.contentType, prompt, prompt && transcriptionPrompt(user.language, []));
      await prisma.message.update({ where: { id: inbound.id }, data: { body } });
    } catch (err) {
      console.error("voice transcription failed", err);
      await reply(user.id, phone, "Couldn't process that voice note — try again or reply by text. 🎙️");
      return;
    }
    if (!body) {
      await reply(user.id, phone, "Couldn't hear anything in that voice note — try again or reply by text. 🎙️");
      return;
    }
  }

  if (!body) return;

  const upper = body.toUpperCase();
  if (["STOP", "UNSUBSCRIBE", "CANCEL", "QUIT"].includes(upper)) {
    await prisma.user.update({ where: { id: user.id }, data: { optedOut: true } });
    await reply(user.id, phone, "You're unsubscribed. Reply START anytime to resume. 👋");
    return;
  }
  if (upper === "START" && user.optedOut) {
    await prisma.user.update({ where: { id: user.id }, data: { optedOut: false } });
    await reply(user.id, phone, "Welcome back! Your morning quizzes resume tomorrow. ☀️");
    return;
  }
  if (user.optedOut) return;

  const { text: feedback, parts, undo } = await handleReply(user, body);
  console.log("whatsapp reply graded", { userId: user.id, messageId: message.id, parts: feedback ? parts.length : 0 });
  if (!feedback) return; // quiz claimed concurrently by another reply
  // A question with a picture is its own message, after the feedback. Sent in
  // order here, not deferred, so the picture can never land after the answer.
  let delivered = false;
  for (const part of picturesOn(user) ? parts : [{ body: feedback, word: null }]) {
    try {
      await sendWithPicture(user, part.word, { body: part.body, kind: "other" });
      delivered = true;
    } catch (err) {
      console.error("webhook reply send failed", err);
      if (delivered) continue;
      // Nothing reached the learner: put the turn back so answering again is graded.
      await undo?.().catch((e) => console.error("failed to reopen the turn after a failed reply", e));
      console.error("whatsapp reply not delivered, turn reopened", { userId: user.id, messageId: message.id });
      return;
    }
  }
}

async function reply(userId: string, to: string, body: string): Promise<boolean> {
  try {
    await sendWhatsApp({ userId, to, body, kind: "other" });
    return true;
  } catch (err) {
    console.error("webhook reply send failed", err);
    return false;
  }
}
