import type { Logger } from "../../../logger";
import { eventTypeSchema } from "@open-inspect/shared/types/sandbox-events";
import { messageStatusSchema } from "@open-inspect/shared/types/sessions";
import { QUESTION_ALREADY_ANSWERED_CODE } from "@open-inspect/shared/types/session-api";
import type { QuestionRepository } from "../../question-repository";
import { promptValidationError } from "@open-inspect/shared/types/prompts";
import {
  enqueuePromptRequestSchema,
  type EnqueuePromptRequest,
} from "../../enqueue-prompt-contract";
import type { MessageService } from "../../services/message.service";
import { parseEventListCursor } from "../../event-cursor";
import { parseMessageListCursor } from "../../message-cursor";
import { SessionAttachmentError } from "../../session-attachment-resolver";
import {
  type PromptRequestLookup,
  sessionTraceFormatSchema,
  sessionTraceIncludeSchema,
} from "../../contracts";
import {
  BudgetExhaustedError,
  PromptQueueFullError,
  PromptModelRefusedError,
  PromptRequestConflictError,
  SessionNotPromptableError,
  SandboxPromptBlockedError,
} from "../../message-queue";

/**
 * HTTP boundary for the prompt/event/artifact/message/trace endpoints: parses
 * requests, delegates to the message service, and maps thrown domain errors
 * to statuses.
 */
const ANSWER_QUESTION_PREVIEW_CHARS = 200;

export class MessagesHandler {
  constructor(
    private readonly messageService: MessageService,
    private readonly questions?: QuestionRepository
  ) {}

  async enqueuePrompt(request: Request, log: Logger): Promise<Response> {
    let answeredQuestionId: string | undefined;
    try {
      const raw = await request.json();
      const result = enqueuePromptRequestSchema.safeParse(raw);
      if (!result.success) {
        return Response.json(promptValidationError(result.error, raw), { status: 400 });
      }

      let body: EnqueuePromptRequest = result.data;
      if (body.answersQuestionId !== undefined) {
        const settled = this.settleAnswer(body);
        if (settled instanceof Response) return settled;
        body = settled;
        answeredQuestionId = body.answersQuestionId;
      }
      return Response.json(await this.messageService.enqueuePrompt(body));
    } catch (error) {
      // The answer was refused after it won the compare-and-set, so let the person answer again.
      if (answeredQuestionId !== undefined) this.questions?.reopen(answeredQuestionId);
      if (error instanceof SessionAttachmentError) {
        return Response.json({ error: error.message }, { status: 400 });
      }
      if (error instanceof SessionNotPromptableError) {
        return Response.json(
          { error: error.message, code: "SESSION_NOT_PROMPTABLE" },
          { status: 409 }
        );
      }
      if (error instanceof SandboxPromptBlockedError) {
        return Response.json(
          { error: error.message, code: "SANDBOX_RECOVERY_REQUIRED" },
          { status: 409 }
        );
      }
      if (error instanceof BudgetExhaustedError) {
        return Response.json({ error: error.message, code: "BUDGET_EXHAUSTED" }, { status: 409 });
      }
      if (error instanceof PromptQueueFullError) {
        return Response.json({ error: error.message, code: "PROMPT_QUEUE_FULL" }, { status: 429 });
      }
      if (error instanceof PromptModelRefusedError) {
        // The same body as POST /sessions' `provider_not_connected` refusal.
        const { code, message, provider } = error.refusal;
        return Response.json(
          { error: message, code, ...(provider ? { provider } : {}) },
          { status: 400 }
        );
      }
      if (error instanceof PromptRequestConflictError) {
        return Response.json(
          { error: error.message, code: "PROMPT_REQUEST_CONFLICT" },
          { status: 409 }
        );
      }
      log.error("handleEnqueuePrompt error", {
        error: error instanceof Error ? error : String(error),
      });
      throw error;
    }
  }

  /**
   * First answer wins: the compare-and-set runs before the prompt is queued, and the queued
   * prompt is rewritten from the stored question so the agent sees which one was answered.
   */
  private settleAnswer(body: EnqueuePromptRequest): EnqueuePromptRequest | Response {
    const questionId = body.answersQuestionId;
    const question = questionId ? this.questions?.get(questionId) : null;
    if (!questionId || !question) {
      return Response.json(
        { error: "Question not found", code: "QUESTION_NOT_FOUND" },
        { status: 404 }
      );
    }
    if (!this.questions?.answerIfOpen(questionId, body.authorId, body.content, Date.now())) {
      return Response.json(
        { error: "Question already answered or replaced", code: QUESTION_ALREADY_ANSWERED_CODE },
        { status: 409 }
      );
    }
    const preview =
      question.text.length > ANSWER_QUESTION_PREVIEW_CHARS
        ? `${question.text.slice(0, ANSWER_QUESTION_PREVIEW_CHARS)}...`
        : question.text;
    return { ...body, content: `Answer to your question '${preview}': ${body.content}` };
  }

  lookupPromptRequest(url: URL): Response {
    const clientRequestId = url.searchParams.get("clientRequestId");
    if (!clientRequestId) {
      return Response.json({ error: "clientRequestId is required" }, { status: 400 });
    }
    return Response.json({
      queued: this.messageService.hasPromptRequest(clientRequestId),
    } satisfies PromptRequestLookup);
  }

  async stop(): Promise<Response> {
    return Response.json(await this.messageService.stop());
  }

  listEvents(url: URL): Response {
    const cursorResult = parseEventListCursor(url.searchParams.get("cursor"));
    const limit = Math.min(parseInt(url.searchParams.get("limit") ?? "50"), 200);
    const type = url.searchParams.get("type");
    const messageId = url.searchParams.get("message_id");

    if (type && !eventTypeSchema.safeParse(type).success) {
      return Response.json({ error: `Invalid event type: ${type}` }, { status: 400 });
    }

    if (!cursorResult.ok) {
      return Response.json({ error: cursorResult.error }, { status: 400 });
    }

    const result = this.messageService.listEvents({
      cursor: cursorResult.cursor,
      limit,
      type,
      messageId,
    });

    return Response.json(result);
  }

  listArtifacts(url: URL): Response {
    const artifactId = url.searchParams.get("artifactId");
    if (artifactId) {
      return Response.json(this.messageService.getArtifact(artifactId));
    }

    return Response.json(this.messageService.listArtifacts());
  }

  listMessages(url: URL): Response {
    const cursorResult = parseMessageListCursor(url.searchParams.get("cursor"));
    const limit = parsePageLimit(url.searchParams.get("limit"), 50, 100);
    if (limit === null) {
      return Response.json({ error: "Invalid limit" }, { status: 400 });
    }
    const status = url.searchParams.get("status");

    if (status && !messageStatusSchema.safeParse(status).success) {
      return Response.json({ error: `Invalid message status: ${status}` }, { status: 400 });
    }

    if (!cursorResult.ok) {
      return Response.json({ error: cursorResult.error }, { status: 400 });
    }

    const result = this.messageService.listMessages({ cursor: cursorResult.cursor, limit, status });

    return Response.json(result);
  }

  exportTrace(url: URL): Response {
    const include = sessionTraceIncludeSchema.safeParse(url.searchParams.get("include") ?? "");
    if (!include.success) {
      return Response.json(
        { error: include.error.issues[0]?.message ?? "Invalid include" },
        { status: 400 }
      );
    }

    const format = sessionTraceFormatSchema.safeParse(url.searchParams.get("format") ?? "full");
    if (!format.success) {
      return Response.json(
        { error: format.error.issues[0]?.message ?? "Invalid format" },
        { status: 400 }
      );
    }

    return Response.json(this.messageService.exportTrace(include.data, format.data));
  }
}

/** A positive integer page size up to `maxLimit`, or null when the query value is malformed. */
function parsePageLimit(
  rawLimit: string | null,
  defaultLimit: number,
  maxLimit: number
): number | null {
  const value = rawLimit ?? String(defaultLimit);
  if (!/^[1-9]\d*$/.test(value)) return null;
  const limit = Number(value);
  return Number.isSafeInteger(limit) && limit <= maxLimit ? limit : null;
}
