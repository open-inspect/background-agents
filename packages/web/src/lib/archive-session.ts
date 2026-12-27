import {
  sessionArchiveResponseSchema,
  type SessionArchiveOutcome,
  type SessionArchiveRequest,
} from "@open-inspect/shared/types/session-archive";
import { toast } from "sonner";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { sessionActionErrorMessage } from "./session-action-error";

const ARCHIVE_SESSION_FALLBACK_ERROR = "Failed to archive session";
const ARCHIVE_PROJECTION_PENDING_MESSAGE =
  "Session archived, but the session list is still updating. Refresh to see it.";

const ARCHIVE_REFUSAL_MESSAGES: Partial<Record<SessionArchiveOutcome, string>> = {
  skipped_queued_work: "Cannot archive a session with queued work",
  skipped_cancelled: "Cancelled sessions cannot be archived",
};

async function archiveSessionErrorMessage(response: Response): Promise<string> {
  if (response.status === 403) {
    return sessionActionErrorMessage(response, ARCHIVE_SESSION_FALLBACK_ERROR);
  }

  if (response.status >= 400 && response.status < 500) {
    const body: unknown = await response.json().catch(() => null);
    if (
      body &&
      typeof body === "object" &&
      "error" in body &&
      typeof body.error === "string" &&
      body.error.trim()
    ) {
      return body.error.trim();
    }

    const parsedOutcome = sessionArchiveResponseSchema.safeParse(body);
    if (parsedOutcome.success) {
      return ARCHIVE_REFUSAL_MESSAGES[parsedOutcome.data.outcome] ?? ARCHIVE_SESSION_FALLBACK_ERROR;
    }
  }

  return ARCHIVE_SESSION_FALLBACK_ERROR;
}

/** The archive committed but its index projection is behind: the server says so with a 503. */
async function archiveCommittedWithoutProjection(response: Response): Promise<boolean> {
  if (response.status !== 503) return false;
  const body: unknown = await response
    .clone()
    .json()
    .catch(() => null);
  return (
    typeof body === "object" &&
    body !== null &&
    "discardedPrompts" in body &&
    typeof body.discardedPrompts === "number"
  );
}

/**
 * Archives a session via the API.
 *
 * Queued prompts refuse the archive unless `discardQueuedPromptIds` names every pending prompt, which
 * callers do only after telling the user that archiving discards those prompts. Returns `true` when the
 * archive committed, including when only the session list's projection is behind (the user is told).
 * Callers are responsible for updating any client-side caches or navigation state.
 */
export async function archiveSession(
  sessionId: string,
  options: SessionArchiveRequest = {}
): Promise<boolean> {
  try {
    const response = await browserApiFetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/archive`,
      {
        method: "POST",
        ...(options.discardQueuedPromptIds?.length
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ discardQueuedPromptIds: options.discardQueuedPromptIds }),
            }
          : {}),
      }
    );
    if (!response.ok) {
      if (await archiveCommittedWithoutProjection(response)) {
        toast.warning(ARCHIVE_PROJECTION_PENDING_MESSAGE);
        return true;
      }
      toast.error(await archiveSessionErrorMessage(response));
      return false;
    }

    return true;
  } catch {
    toast.error(ARCHIVE_SESSION_FALLBACK_ERROR);
    return false;
  }
}
