import { NextRequest } from "next/server";
import crypto from "crypto";
import { z } from "zod";
import { prisma } from "@/lib/db";
import { hasOpenServiceWindow, sendLessonNow } from "@/lib/engine";

// Debugging only: list learners and send one of them a lesson right now.
// Disabled (404) unless DEBUG_SECRET is set; every call needs it as a Bearer token.

export const maxDuration = 60;

function denied(request: NextRequest): Response | null {
  const secret = process.env.DEBUG_SECRET;
  if (!secret) return new Response("Not found", { status: 404 });
  const expected = Buffer.from(`Bearer ${secret}`);
  const given = Buffer.from(request.headers.get("authorization") ?? "");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return new Response("Unauthorized", { status: 401 });
  }
  return null;
}

export async function GET(request: NextRequest) {
  const no = denied(request);
  if (no) return no;
  const users = await prisma.user.findMany({
    orderBy: { createdAt: "desc" },
    take: 50,
    include: { messages: { where: { direction: "in" }, orderBy: { createdAt: "desc" }, take: 1 } },
  });
  return Response.json({
    users: await Promise.all(
      users.map(async (u) => ({
        id: u.id,
        phone: `…${u.phone.slice(-4)}`,
        language: u.language,
        verified: u.verified,
        placementDone: u.placementDone,
        optedOut: u.optedOut,
        createdAt: u.createdAt,
        lastInboundAt: u.messages[0]?.createdAt ?? null,
        serviceWindowOpen: await hasOpenServiceWindow(u.id),
      }))
    ),
  });
}

const bodySchema = z.object({ userId: z.string().min(1) });

export async function POST(request: NextRequest) {
  const no = denied(request);
  if (no) return no;
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return Response.json({ error: "Body must be { userId }" }, { status: 400 });

  const user = await prisma.user.findUnique({ where: { id: parsed.data.userId } });
  if (!user) return Response.json({ error: "No such user" }, { status: 404 });
  if (!user.verified || user.optedOut) {
    return Response.json({ error: "User is not verified or has opted out" }, { status: 409 });
  }

  const serviceWindowOpen = await hasOpenServiceWindow(user.id);
  try {
    const lesson = await sendLessonNow(user);
    console.log("debug lesson send", { userId: user.id, sent: Boolean(lesson) });
    return Response.json({ ok: true, sent: Boolean(lesson), messageId: lesson?.id ?? null, serviceWindowOpen });
  } catch (err) {
    console.error("debug lesson send failed", err);
    return Response.json(
      { ok: false, serviceWindowOpen, error: err instanceof Error ? err.message : String(err) },
      { status: 502 }
    );
  }
}
