import { askUserRequestSchema } from "@open-inspect/shared/types/session-api";
import type { AskDeliveryResult } from "../../callback-notification-service";
import type { MessageRepository } from "../../message-repository";
import type { QuestionRepository } from "../../question-repository";

/** HTTP status for each refusal; the body carries the same code for the sandbox tool. */
const REFUSAL_STATUS: Record<
  Exclude<AskDeliveryResult, { ok: true }>["reason"] | "no_active_turn",
  number
> = {
  not_slack_session: 403,
  session_scope_denied: 403,
  delivery_failed: 502,
  no_active_turn: 409,
};

/**
 * Records an agent question and posts it to the Slack thread that started the
 * session. The agent supplies only the question; the thread comes from the
 * processing message's stored callback context.
 */
export class AskUserHandler {
  constructor(
    private readonly messageRepository: Pick<MessageRepository, "getProcessingMessage">,
    private readonly questions: QuestionRepository,
    private readonly post: (
      messageId: string,
      ask: { questionId: string; question: string; options: string[]; allowFreeText: boolean }
    ) => Promise<AskDeliveryResult>,
    private readonly generateId: () => string,
    private readonly now: () => number = () => Date.now()
  ) {}

  async handle(request: Request): Promise<Response> {
    const parsed = askUserRequestSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) {
      return Response.json(
        { error: "invalid_input", message: parsed.error.issues[0]?.message ?? "Invalid body." },
        { status: 400 }
      );
    }
    const processing = this.messageRepository.getProcessingMessage();
    if (!processing) return refusal("no_active_turn");

    const options = parsed.data.options ?? [];
    const allowFreeText = parsed.data.allowFreeText ?? true;
    if (options.length === 0 && !allowFreeText) {
      return Response.json(
        { error: "invalid_input", message: "Provide options or allow free text." },
        { status: 400 }
      );
    }
    const questionId = this.generateId();
    this.questions.create({
      id: questionId,
      messageId: processing.id,
      text: parsed.data.question,
      options,
      allowFreeText,
      now: this.now(),
    });
    const delivery = await this.post(processing.id, {
      questionId,
      question: parsed.data.question,
      options,
      allowFreeText,
    });
    if (!delivery.ok) {
      this.questions.delete(questionId);
      return refusal(delivery.reason);
    }
    // One open question at a time: the new one replaces whatever was open.
    this.questions.expireOpenExcept(questionId);
    return Response.json({ ok: true, questionId });
  }
}

function refusal(reason: keyof typeof REFUSAL_STATUS): Response {
  return Response.json({ error: reason }, { status: REFUSAL_STATUS[reason] });
}
