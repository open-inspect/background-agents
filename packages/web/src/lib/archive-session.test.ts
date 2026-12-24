import { afterEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { archiveSession } from "./archive-session";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), warning: vi.fn() },
}));

describe("archiveSession", () => {
  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it("posts to the archive endpoint and returns true on success", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(Response.json({ status: "archived", outcome: "archived" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(archiveSession("session-1")).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("/api/sessions/session-1/archive", {
      method: "POST",
      mode: "same-origin",
      credentials: "same-origin",
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("asks the server to discard queued prompts only when told to", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(Response.json({ status: "archived", outcome: "archived" }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(archiveSession("session-1", { discardQueuedPromptIds: ["m1"] })).resolves.toBe(
      true
    );
    await expect(archiveSession("session-2", {})).resolves.toBe(true);

    expect(fetchMock).toHaveBeenNthCalledWith(1, "/api/sessions/session-1/archive", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ discardQueuedPromptIds: ["m1"] }),
      mode: "same-origin",
      credentials: "same-origin",
    });
    expect(fetchMock).toHaveBeenNthCalledWith(2, "/api/sessions/session-2/archive", {
      method: "POST",
      mode: "same-origin",
      credentials: "same-origin",
    });
  });

  it("reports a committed archive whose projection is behind as a success to refresh", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          Response.json(
            { error: "Session archive projection unavailable", discardedPrompts: 2 },
            { status: 503 }
          )
        )
    );

    await expect(
      archiveSession("session-1", { discardQueuedPromptIds: ["m1", "m2"] })
    ).resolves.toBe(true);

    expect(toast.warning).toHaveBeenCalledWith(
      "Session archived, but the session list is still updating. Refresh to see it."
    );
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("keeps other 503 responses as failures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(Response.json({ error: "down" }, { status: 503 }))
    );

    await expect(archiveSession("session-1")).resolves.toBe(false);

    expect(toast.error).toHaveBeenCalledWith("Failed to archive session");
    expect(toast.warning).not.toHaveBeenCalled();
  });

  it("toasts why archiving is refused while a prompt is processing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json(
          {
            error: "Cannot archive a session while a prompt is processing",
            outcome: "skipped_queued_work",
          },
          { status: 409 }
        )
      )
    );

    await expect(archiveSession("session-1", { discardQueuedPromptIds: ["m1"] })).resolves.toBe(
      false
    );

    expect(toast.error).toHaveBeenCalledWith(
      "Cannot archive a session while a prompt is processing"
    );
  });

  it("toasts the server error reason when archiving is refused for queued work or cancellation", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { error: "Cannot archive a session with queued work", outcome: "skipped_queued_work" },
          { status: 409 }
        )
      )
      .mockResolvedValueOnce(
        Response.json(
          { error: "Cancelled sessions cannot be archived", outcome: "skipped_cancelled" },
          { status: 409 }
        )
      )
      .mockResolvedValueOnce(Response.json({ error: "Session not found" }, { status: 404 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(archiveSession("session-1")).resolves.toBe(false);
    await expect(archiveSession("session-2")).resolves.toBe(false);
    await expect(archiveSession("session-3")).resolves.toBe(false);

    expect(toast.error).toHaveBeenNthCalledWith(1, "Cannot archive a session with queued work");
    expect(toast.error).toHaveBeenNthCalledWith(2, "Cancelled sessions cannot be archived");
    expect(toast.error).toHaveBeenNthCalledWith(3, "Session not found");
  });

  it("maps structured archive refusal outcomes even when the error string is absent", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ outcome: "skipped_queued_work" }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ outcome: "skipped_cancelled" }, { status: 409 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(archiveSession("session-1")).resolves.toBe(false);
    await expect(archiveSession("session-2")).resolves.toBe(false);

    expect(toast.error).toHaveBeenNthCalledWith(1, "Cannot archive a session with queued work");
    expect(toast.error).toHaveBeenNthCalledWith(2, "Cancelled sessions cannot be archived");
  });

  it("preserves the 403 reason_code format", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ error: "Forbidden", reason_code: "session_read_only" }, { status: 403 })
      )
      .mockResolvedValueOnce(Response.json({ error: "Forbidden" }, { status: 403 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(archiveSession("session-1")).resolves.toBe(false);
    await expect(archiveSession("session-2")).resolves.toBe(false);

    expect(toast.error).toHaveBeenNthCalledWith(1, "Failed to archive session (session_read_only)");
    expect(toast.error).toHaveBeenNthCalledWith(2, "Failed to archive session");
  });

  it("falls back to the generic message for server, malformed, and network failures", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ error: "internal boom" }, { status: 500 }))
      .mockResolvedValueOnce(new Response("not JSON", { status: 409 }))
      .mockResolvedValueOnce(Response.json({ error: "   " }, { status: 409 }))
      .mockRejectedValueOnce(new Error("network down"));
    vi.stubGlobal("fetch", fetchMock);

    for (let i = 0; i < 4; i++) {
      await expect(archiveSession("session-1")).resolves.toBe(false);
    }

    expect(toast.error).toHaveBeenCalledTimes(4);
    for (let i = 1; i <= 4; i++) {
      expect(toast.error).toHaveBeenNthCalledWith(i, "Failed to archive session");
    }
  });
});
