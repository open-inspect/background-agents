import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallbackNotificationService } from "../../src/session/callback-notification-service";
import { EventRepository } from "../../src/session/event-repository";
import { MessageRepository } from "../../src/session/message-repository";
import { SessionAttachmentRepository } from "../../src/session/session-attachment-repository";
import { cleanD1Tables } from "./cleanup";
import { componentsOf, runInSessionDO } from "./session-do-access";
import { initNamedSession, queryDO, seedSandboxAuth } from "./helpers";

const AUTH_TOKEN = "archive-queued-token";
const SANDBOX_ID = "archive-queued-sandbox";
const ALL_PROMPT_IDS = ["msg-review", "msg-slack", "msg-web"];
const REVIEW_CONTEXT = JSON.stringify({
  source: "github_review",
  repositoryId: 12345,
  repoOwner: "acme",
  repoName: "web-app",
  headSha: "a".repeat(40),
});

beforeEach(cleanD1Tables);
afterEach(() => {
  vi.restoreAllMocks();
  return cleanD1Tables();
});

interface MessageRow {
  id: string;
  status: string;
  error_message: string | null;
}

/**
 * A session wedged the way production left it: active, the sandbox fenced as stale, and the
 * preservation record unknown because the provider never confirmed the save, so queued work is
 * held with nothing that would ever release it.
 */
async function seedWedgedSession(name: string) {
  const { stub } = await initNamedSession(`${name}-${Date.now()}`);
  await seedSandboxAuth(stub, { authToken: AUTH_TOKEN, sandboxId: SANDBOX_ID, status: "stale" });
  const [sandbox] = await queryDO<{ created_at: number }>(stub, "SELECT created_at FROM sandbox");
  const [participant] = await queryDO<{ id: string }>(stub, "SELECT id FROM participants LIMIT 1");
  const now = Date.now();
  await runInSessionDO(stub, (_instance, state) => {
    state.storage.sql.exec(
      `INSERT INTO sandbox_preservation (singleton, state) VALUES (1, ?)
       ON CONFLICT(singleton) DO UPDATE SET state = excluded.state`,
      JSON.stringify({
        phase: "unknown",
        generation: { sandboxId: SANDBOX_ID, createdAt: sandbox.created_at },
        provider: "modal-vm",
        providerObjectId: "sb-held",
        error: "The provider did not confirm the save. The previous recovery point is unchanged.",
        reason: "heartbeat_timeout",
        operationId: "failed-capture",
        lifetimeKind: "finite",
        expiresAtMs: now + 30 * 60_000,
        drainAtMs: now + 20 * 60_000,
        stopByMs: now - 60_000,
        captureByMs: now - 30_000,
        retireByMs: now - 10_000,
        continuationPaused: true,
        generationReady: true,
        runtimeReady: true,
        lifecyclePolicy: "confirmed",
        protocolVersion: 1,
      })
    );
    state.storage.sql.exec("UPDATE session SET status = 'active'");
    const insert = (
      id: string,
      source: string,
      callbackContext: string | null,
      createdAt: number
    ) =>
      state.storage.sql.exec(
        `INSERT INTO messages (id, author_id, content, source, callback_context, status, created_at)
         VALUES (?, ?, 'queued', ?, ?, 'pending', ?)`,
        id,
        participant.id,
        source,
        callbackContext,
        createdAt
      );
    insert("msg-review", "github", REVIEW_CONTEXT, now - 3000);
    insert("msg-slack", "slack", JSON.stringify({ channel: "C1", threadTs: "1.1" }), now - 2000);
    insert("msg-web", "web", null, now - 1000);
  });
  return { stub, participantId: participant.id };
}

function archive(stub: DurableObjectStub, body?: unknown) {
  return stub.fetch("http://internal/internal/archive", {
    method: "POST",
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

const messages = (stub: DurableObjectStub) =>
  queryDO<MessageRow>(stub, "SELECT id, status, error_message FROM messages ORDER BY created_at");
const sessionStatus = async (stub: DurableObjectStub) =>
  (await queryDO<{ status: string }>(stub, "SELECT status FROM session"))[0].status;

describe("archiving a session with queued prompts", () => {
  it("shows why the queue never dispatches: an unknown save holds work until recovery", async () => {
    const { stub } = await seedWedgedSession("archive-stall");

    const observed = await runInSessionDO(stub, async (instance) => {
      const { lifecycleManager, messageQueue } = componentsOf(instance);
      const mayProcess = lifecycleManager.mayProcessQueuedWork();
      await messageQueue.processMessageQueue();
      return { mayProcess, shutdown: lifecycleManager.shutdownSnapshot() };
    });

    expect(observed.mayProcess).toBe(false);
    expect(observed.shutdown).toMatchObject({ phase: "unknown", continuationPaused: true });
    expect(await messages(stub)).toEqual([
      expect.objectContaining({ id: "msg-review", status: "pending" }),
      expect.objectContaining({ id: "msg-slack", status: "pending" }),
      expect.objectContaining({ id: "msg-web", status: "pending" }),
    ]);
    expect(await queryDO(stub, "SELECT status FROM sandbox")).toEqual([{ status: "stale" }]);
  });

  it("leaves a callback-bearing prompt unremovable one at a time", async () => {
    const { stub } = await seedWedgedSession("archive-individual");

    const removed = await runInSessionDO(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const transaction = <T>(callback: () => T) => state.storage.transactionSync(callback);
      const messageRepository = new MessageRepository(
        sql,
        transaction,
        new SessionAttachmentRepository(sql),
        new EventRepository(sql, transaction)
      );
      return ["msg-review", "msg-slack", "msg-web"].map((id) =>
        messageRepository.cancelPendingMessage(id)
      );
    });

    expect(removed).toEqual([false, false, true]);
  });

  it.each([
    ["no body", undefined],
    ["an empty object", {}],
  ])("is refused with %s, leaving the queue alone", async (_name, body) => {
    const { stub } = await seedWedgedSession("archive-refused");

    const response = await archive(stub, body);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Cannot archive a session with queued work",
      outcome: "skipped_queued_work",
    });
    expect(await sessionStatus(stub)).toBe("active");
    expect((await messages(stub)).map((message) => message.status)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);
  });

  it("discards every pending prompt, settles their callbacks, and archives", async () => {
    const { stub } = await seedWedgedSession("archive-discard");
    const notifyComplete = vi
      .spyOn(CallbackNotificationService.prototype, "notifyComplete")
      .mockResolvedValue();

    const response = await archive(stub, { discardQueuedPromptIds: ALL_PROMPT_IDS });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "archived",
      outcome: "archived",
      discardedPrompts: 3,
    });
    expect(await sessionStatus(stub)).toBe("archived");
    expect(await messages(stub)).toEqual(
      ["msg-review", "msg-slack", "msg-web"].map((id) => ({
        id,
        status: "failed",
        error_message: "Session was archived before this prompt started",
      }))
    );
    await vi.waitFor(() => expect(notifyComplete).toHaveBeenCalledTimes(3));
    for (const id of ["msg-review", "msg-slack", "msg-web"]) {
      expect(notifyComplete).toHaveBeenCalledWith(
        id,
        false,
        "Session was archived before this prompt started"
      );
    }
  });

  it("does not revive discarded prompts on unarchive", async () => {
    const { stub } = await seedWedgedSession("archive-unarchive");
    vi.spyOn(CallbackNotificationService.prototype, "notifyComplete").mockResolvedValue();
    await archive(stub, { discardQueuedPromptIds: ALL_PROMPT_IDS });

    const restored = await stub.fetch("http://internal/internal/unarchive", { method: "POST" });

    expect(restored.status).toBe(200);
    expect(await restored.json()).toEqual({ status: "failed" });
    expect(await sessionStatus(stub)).toBe("failed");
    expect((await messages(stub)).map((message) => message.status)).toEqual([
      "failed",
      "failed",
      "failed",
    ]);
  });

  it("refuses, discarding nothing, when a prompt arrived after the confirmed set", async () => {
    const { stub } = await seedWedgedSession("archive-unconfirmed");
    const notifyComplete = vi
      .spyOn(CallbackNotificationService.prototype, "notifyComplete")
      .mockResolvedValue();

    const response = await archive(stub, { discardQueuedPromptIds: ["msg-review", "msg-slack"] });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "The queued prompts changed since you confirmed discarding them",
      outcome: "skipped_queued_work",
    });
    expect(await sessionStatus(stub)).toBe("active");
    expect((await messages(stub)).map((message) => message.status)).toEqual([
      "pending",
      "pending",
      "pending",
    ]);
    expect(notifyComplete).not.toHaveBeenCalled();
  });

  it("keeps refusing while a prompt is processing, and discards nothing", async () => {
    const { stub } = await seedWedgedSession("archive-processing");
    await queryDO(stub, "UPDATE messages SET status = 'processing' WHERE id = 'msg-review'");
    const notifyComplete = vi
      .spyOn(CallbackNotificationService.prototype, "notifyComplete")
      .mockResolvedValue();

    const response = await archive(stub, { discardQueuedPromptIds: ALL_PROMPT_IDS });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Cannot archive a session while a prompt is processing",
      outcome: "skipped_queued_work",
    });
    expect(await sessionStatus(stub)).toBe("active");
    expect((await messages(stub)).map((message) => message.status)).toEqual([
      "processing",
      "pending",
      "pending",
    ]);
    expect(notifyComplete).not.toHaveBeenCalled();
  });

  it("rejects a malformed discard flag without changing anything", async () => {
    const { stub } = await seedWedgedSession("archive-bad-flag");

    const response = await archive(stub, { discardQueuedPromptIds: "yes" });

    expect(response.status).toBe(400);
    expect(await sessionStatus(stub)).toBe("active");
  });
});
