import { NextRequest, NextResponse } from "next/server";
import { readSession, uidHash } from "@/lib/server/auth";
import { blobConfigured } from "@/lib/server/library";
import { readMemory, sanitizeMemory, writeMemory } from "@/lib/server/users";
import { PERSONAS } from "@/lib/personas";

// The signed-in runner's trainer memory: which library lines they have
// heard and what each trainer last improvised, mirrored from the device so
// it survives a reinstall. Keyed off the session, like the profile.

export const runtime = "nodejs";

export async function GET(req: NextRequest) {
  const session = readSession(req);
  if (!session) return NextResponse.json({ error: "sign in required" }, { status: 401 });
  if (!blobConfigured()) return NextResponse.json({ memory: null, storage: false });
  const memory = await readMemory(uidHash(session.sub)).catch(() => null);
  return NextResponse.json({ memory, storage: true });
}

export async function PUT(req: NextRequest) {
  const session = readSession(req);
  if (!session) return NextResponse.json({ error: "sign in required" }, { status: 401 });
  if (!blobConfigured()) return NextResponse.json({ error: "storage unavailable" }, { status: 503 });
  // A full memory is tens of kilobytes; anything far past that is not ours.
  const raw = await req.text();
  if (raw.length > 400_000) return NextResponse.json({ error: "too large" }, { status: 413 });
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  try {
    await writeMemory(uidHash(session.sub), sanitizeMemory(body, Object.keys(PERSONAS)));
    return NextResponse.json({ ok: true });
  } catch {
    return NextResponse.json({ error: "save failed" }, { status: 503 });
  }
}
