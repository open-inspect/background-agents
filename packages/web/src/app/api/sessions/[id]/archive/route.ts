import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import {
  sessionArchiveRequestSchema,
  type SessionArchiveRequest,
} from "@open-inspect/shared/types/session-archive";
import { controlPlaneUserFetch } from "@/lib/control-plane";

/** A bodyless request is a plain archive; a body must carry only what archive understands. */
async function readArchiveRequest(request: NextRequest): Promise<SessionArchiveRequest | null> {
  const text = await request.text();
  if (!text.trim()) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = sessionArchiveRequestSchema.safeParse(raw);
  return parsed.success ? { discardQueuedPrompts: parsed.data.discardQueuedPrompts } : null;
}

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;

  const archiveRequest = await readArchiveRequest(request);
  if (!archiveRequest) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  try {
    // userId is derived by the control plane from the Bearer principal and
    // is rejected in the body under strict enforcement.
    const response = await controlPlaneUserFetch(`/sessions/${encodeURIComponent(id)}/archive`, {
      method: "POST",
      body: JSON.stringify(archiveRequest),
    });

    const data = await response.json();

    if (!response.ok) {
      return NextResponse.json(data, { status: response.status });
    }

    return NextResponse.json(data);
  } catch (error) {
    console.error("Archive session error:", error);
    return NextResponse.json({ error: "Failed to archive session" }, { status: 500 });
  }
}
