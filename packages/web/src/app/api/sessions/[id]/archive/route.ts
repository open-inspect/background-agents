import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import {
  sessionArchiveRequestSchema,
  type SessionArchiveRequest,
} from "@open-inspect/shared/types/session-archive";
import { readBodyCapped } from "@open-inspect/shared/http-body";
import { controlPlaneUserFetch } from "@/lib/control-plane";

// The only field is a boolean, so a legitimate body is a few dozen bytes.
const MAX_ARCHIVE_BODY_BYTES = 1024;

/** A bodyless request is a plain archive; a body must carry only what archive understands. */
async function readArchiveRequest(
  request: NextRequest
): Promise<SessionArchiveRequest | "too_large" | null> {
  const bytes = await readBodyCapped(request.body, MAX_ARCHIVE_BODY_BYTES);
  if (bytes === null) return "too_large";
  const text = new TextDecoder().decode(bytes);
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
  if (archiveRequest === "too_large") {
    return NextResponse.json({ error: "Request body too large" }, { status: 413 });
  }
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
