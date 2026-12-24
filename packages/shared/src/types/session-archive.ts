import { z } from "zod";
import { MAX_UNFINISHED_PROMPTS } from "./prompts";

/** Maximum number of explicitly selected sessions in one archive request. */
export const MAX_SESSION_ARCHIVE_BATCH_SIZE = 25;

export const sessionBatchArchiveRequestSchema = z.strictObject({
  sessionIds: z
    .array(z.string().trim().min(1).max(256))
    .min(1)
    .max(MAX_SESSION_ARCHIVE_BATCH_SIZE)
    .refine((ids) => new Set(ids).size === ids.length, "Session IDs must be unique"),
});

export type SessionBatchArchiveRequest = z.infer<typeof sessionBatchArchiveRequestSchema>;

/** The only field is a bounded list of IDs, so a larger body is refused before it is parsed. */
export const MAX_SESSION_ARCHIVE_REQUEST_BODY_BYTES = 4 * 1024;

/**
 * Body of a single-session archive request. Archive refuses while prompts are queued unless the
 * caller names the pending prompts the user confirmed discarding. A pending prompt outside that
 * set refuses the archive, so the discard never exceeds what was shown, and a prompt that is
 * processing is never discarded.
 */
export const sessionArchiveRequestSchema = z.object({
  discardQueuedPromptIds: z
    .array(z.string().min(1).max(256))
    .max(MAX_UNFINISHED_PROMPTS)
    .optional(),
});

export type SessionArchiveRequest = z.infer<typeof sessionArchiveRequestSchema>;

/** Outcomes decided by the session that owns the lifecycle state. */
export const sessionArchiveOutcomeSchema = z.enum([
  "archived",
  "already_archived",
  "skipped_cancelled",
  "skipped_queued_work",
]);

export type SessionArchiveOutcome = z.infer<typeof sessionArchiveOutcomeSchema>;

export const SESSION_ARCHIVE_HTTP_STATUS = {
  archived: 200,
  already_archived: 200,
  skipped_cancelled: 409,
  skipped_queued_work: 409,
} as const satisfies Record<SessionArchiveOutcome, number>;

/** The single-session endpoint also retains its existing status/error fields. */
export const sessionArchiveResponseSchema = z.object({
  outcome: sessionArchiveOutcomeSchema,
  /** Queued prompts this archive discarded; absent on refusals and older control planes. */
  discardedPrompts: z.number().int().nonnegative().optional(),
});

export const sessionBatchArchiveResultSchema = z.strictObject({
  sessionId: z.string(),
  outcome: z.enum([...sessionArchiveOutcomeSchema.options, "not_found", "failed"]),
});

export type SessionBatchArchiveResult = z.infer<typeof sessionBatchArchiveResultSchema>;

export const sessionBatchArchiveResponseSchema = z.strictObject({
  results: z.array(sessionBatchArchiveResultSchema),
  skipped: z.array(
    z.strictObject({
      sessionId: z.string(),
      reason: z.enum(["not_found", "missing_permission", "not_member"]),
    })
  ),
});

export type SessionBatchArchiveResponse = z.infer<typeof sessionBatchArchiveResponseSchema>;
