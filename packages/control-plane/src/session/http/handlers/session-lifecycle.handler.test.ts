import { describe, expect, it, vi } from "vitest";
import { createMockSession } from "../../../sandbox/lifecycle/test-helpers";
import type { MessageRepository } from "../../message-repository";
import type { PendingPromptDiscard } from "../../message-queue";
import type { SandboxStateReader } from "../../sandbox-ports";
import type { SessionCoreRepository } from "../../session-core-repository";
import type { SessionStatusService } from "../../session-status-service";
import type { SessionTitleService } from "../../title-service";
import { SessionLifecycleHandler } from "./session-lifecycle.handler";

function archiveRequest(body: unknown): Request {
  return new Request("http://internal/internal/archive", {
    method: "POST",
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

function createHandler({
  pendingOrProcessing = 0,
  processing = false,
  status = "active",
}: { pendingOrProcessing?: number; processing?: boolean; status?: "active" | "cancelled" } = {}) {
  const startProjection = vi.fn(async () => true);
  const beginTransition = vi.fn<SessionStatusService["prepareTransition"]>(() => startProjection);
  const events: string[] = [];
  const confirmIndexStatus = vi.fn<SessionStatusService["confirmIndexStatus"]>();
  const preserveForArchive = vi.fn(async () => undefined);
  const publish = vi.fn();
  const discardPendingPrompts = vi.fn<(error: string) => PendingPromptDiscard>(() => ({
    count: pendingOrProcessing - (processing ? 1 : 0),
    publish,
  }));
  const handler = new SessionLifecycleHandler(
    {
      getSession: () => createMockSession({ status }),
      transaction: <T>(callback: () => T) => {
        const result = callback();
        events.push("commit");
        return result;
      },
    } as SessionCoreRepository,
    {} as SandboxStateReader,
    {
      getPendingOrProcessingCount: () => pendingOrProcessing,
      getProcessingMessage: () => (processing ? { id: "running" } : null),
      listPendingMessagesWithCreatedAt: () =>
        Array.from({ length: pendingOrProcessing - (processing ? 1 : 0) }, (_, index) => ({
          id: `p${index + 1}`,
          created_at: index,
        })),
    } as MessageRepository,
    { prepareTransition: beginTransition, confirmIndexStatus } as unknown as SessionStatusService,
    {} as SessionTitleService,
    { cancelSandbox: vi.fn(), preserveForArchive },
    "session-do-id",
    vi.fn(),
    discardPendingPrompts
  );
  return {
    handler,
    beginTransition,
    startProjection,
    events,
    confirmIndexStatus,
    preserveForArchive,
    discardPendingPrompts,
    publish,
  };
}

describe("SessionLifecycleHandler.archive", () => {
  it("archives successfully without participant authorization", async () => {
    const { handler, beginTransition, preserveForArchive } = createHandler();

    const response = await handler.archive();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "archived",
      outcome: "archived",
      discardedPrompts: 0,
    });
    expect(beginTransition).toHaveBeenCalledWith("archived");
    expect(preserveForArchive).toHaveBeenCalledOnce();
    expect(beginTransition.mock.invocationCallOrder[0]).toBeLessThan(
      preserveForArchive.mock.invocationCallOrder[0]
    );
  });

  it("does not preserve when the synchronous local transition fails", async () => {
    const { handler, beginTransition, preserveForArchive, confirmIndexStatus } = createHandler();
    beginTransition.mockImplementation(() => {
      throw new Error("local status write failed");
    });

    await expect(handler.archive()).rejects.toThrow("local status write failed");

    expect(preserveForArchive).not.toHaveBeenCalled();
    expect(confirmIndexStatus).not.toHaveBeenCalled();
  });

  it.each([
    ["no body", undefined],
    ["an empty body", archiveRequest("")],
    ["an empty object", archiveRequest({})],
  ])("refuses queued work without discarding it for %s", async (_name, request) => {
    const { handler, beginTransition, preserveForArchive, discardPendingPrompts } = createHandler({
      pendingOrProcessing: 2,
    });

    const response = await handler.archive(request);

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Cannot archive a session with queued work",
      outcome: "skipped_queued_work",
    });
    expect(discardPendingPrompts).not.toHaveBeenCalled();
    expect(beginTransition).not.toHaveBeenCalled();
    expect(preserveForArchive).not.toHaveBeenCalled();
  });

  it("discards pending prompts and archives when asked to", async () => {
    const { handler, beginTransition, preserveForArchive, discardPendingPrompts, publish } =
      createHandler({ pendingOrProcessing: 2 });

    const response = await handler.archive(
      archiveRequest({ discardQueuedPromptIds: ["p1", "p2"] })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "archived",
      outcome: "archived",
      discardedPrompts: 2,
    });
    expect(discardPendingPrompts).toHaveBeenCalledOnce();
    expect(beginTransition).toHaveBeenCalledWith("archived");
    expect(preserveForArchive).toHaveBeenCalledOnce();
    // The prompts close before the status commits, and nothing is announced until both have.
    expect(discardPendingPrompts.mock.invocationCallOrder[0]).toBeLessThan(
      beginTransition.mock.invocationCallOrder[0]
    );
    expect(beginTransition.mock.invocationCallOrder[0]).toBeLessThan(
      publish.mock.invocationCallOrder[0]
    );
  });

  it.each([
    ["an empty confirmation", []],
    ["a confirmation missing a prompt that arrived since", ["p1"]],
  ])("refuses, discarding nothing, on %s", async (_name, confirmed) => {
    const { handler, beginTransition, discardPendingPrompts } = createHandler({
      pendingOrProcessing: 2,
    });

    const response = await handler.archive(archiveRequest({ discardQueuedPromptIds: confirmed }));

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "The queued prompts changed since you confirmed discarding them",
      outcome: "skipped_queued_work",
    });
    expect(discardPendingPrompts).not.toHaveBeenCalled();
    expect(beginTransition).not.toHaveBeenCalled();
  });

  it("archives when a confirmed prompt has since left the queue", async () => {
    const { handler, discardPendingPrompts } = createHandler({
      pendingOrProcessing: 1,
    });

    const response = await handler.archive(
      archiveRequest({ discardQueuedPromptIds: ["p1", "already-finished"] })
    );

    expect(response.status).toBe(200);
    expect(discardPendingPrompts).toHaveBeenCalledOnce();
  });

  it("starts the status projection only after the transaction commits", async () => {
    const { handler, startProjection, events, publish } = createHandler({ pendingOrProcessing: 1 });
    startProjection.mockImplementation(async () => {
      events.push("project");
      return true;
    });
    publish.mockImplementation(() => events.push("publish"));

    await handler.archive(archiveRequest({ discardQueuedPromptIds: ["p1"] }));

    expect(events).toEqual(["commit", "project", "publish"]);
  });

  it("starts no projection when the transaction fails", async () => {
    const { handler, beginTransition, startProjection } = createHandler();
    beginTransition.mockImplementation(() => {
      throw new Error("local status write failed");
    });

    await expect(handler.archive()).rejects.toThrow("local status write failed");

    expect(startProjection).not.toHaveBeenCalled();
  });

  it("reports the committed discard when the index projection is unavailable", async () => {
    const { handler, confirmIndexStatus } = createHandler({
      pendingOrProcessing: 2,
    });
    confirmIndexStatus.mockRejectedValue(new Error("index down"));

    const response = await handler.archive(
      archiveRequest({ discardQueuedPromptIds: ["p1", "p2"] })
    );

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: "Session archive projection unavailable",
      discardedPrompts: 2,
    });
  });

  it("keeps refusing while a prompt is processing, even when asked to discard", async () => {
    const { handler, beginTransition, preserveForArchive, discardPendingPrompts } = createHandler({
      pendingOrProcessing: 2,
      processing: true,
    });

    const response = await handler.archive(
      archiveRequest({ discardQueuedPromptIds: ["p1", "p2"] })
    );

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Cannot archive a session while a prompt is processing",
      outcome: "skipped_queued_work",
    });
    expect(discardPendingPrompts).not.toHaveBeenCalled();
    expect(beginTransition).not.toHaveBeenCalled();
    expect(preserveForArchive).not.toHaveBeenCalled();
  });

  it("does not announce discarded prompts when the status commit fails", async () => {
    const { handler, beginTransition, publish } = createHandler({ pendingOrProcessing: 1 });
    beginTransition.mockImplementation(() => {
      throw new Error("local status write failed");
    });

    await expect(
      handler.archive(archiveRequest({ discardQueuedPromptIds: ["p1", "p2"] }))
    ).rejects.toThrow("local status write failed");

    expect(publish).not.toHaveBeenCalled();
  });

  it("never discards from a cancelled session", async () => {
    const { handler, discardPendingPrompts } = createHandler({
      pendingOrProcessing: 1,
      status: "cancelled",
    });

    const response = await handler.archive(
      archiveRequest({ discardQueuedPromptIds: ["p1", "p2"] })
    );

    expect(response.status).toBe(409);
    expect(discardPendingPrompts).not.toHaveBeenCalled();
  });

  it.each([
    ["malformed JSON", archiveRequest("{")],
    ["a non-list option", archiveRequest({ discardQueuedPromptIds: "p1" })],
  ])("rejects %s", async (_name, request) => {
    const { handler, beginTransition } = createHandler({ pendingOrProcessing: 1 });

    const response = await handler.archive(request);

    expect(response.status).toBe(400);
    expect(beginTransition).not.toHaveBeenCalled();
  });

  it("ignores fields it does not define", async () => {
    const { handler } = createHandler();

    const response = await handler.archive(archiveRequest({ userId: "user-1" }));

    expect(response.status).toBe(200);
  });
});
