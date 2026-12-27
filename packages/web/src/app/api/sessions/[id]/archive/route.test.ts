import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const controlPlaneUserFetch = vi.hoisted(() => vi.fn());
vi.mock("@/lib/control-plane", () => ({ controlPlaneUserFetch }));

import { MAX_SESSION_ARCHIVE_REQUEST_BODY_BYTES } from "@open-inspect/shared/types/session-archive";
import { POST } from "./route";

function archiveRequest(body?: string) {
  return new NextRequest("http://localhost/api/sessions/session-1/archive", {
    method: "POST",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body }),
  });
}

const params = { params: Promise.resolve({ id: "session-1" }) };

describe("POST /api/sessions/[id]/archive", () => {
  beforeEach(() => {
    controlPlaneUserFetch.mockReset();
    controlPlaneUserFetch.mockResolvedValue(Response.json({ status: "archived" }));
  });

  it.each([
    ["a bodyless request", undefined, {}],
    ["an empty object", "{}", {}],
    [
      "the discard option",
      JSON.stringify({ discardQueuedPromptIds: ["m1"] }),
      { discardQueuedPromptIds: ["m1"] },
    ],
    [
      "nothing but the option",
      JSON.stringify({ userId: "x", discardQueuedPromptIds: ["m1"] }),
      { discardQueuedPromptIds: ["m1"] },
    ],
  ])("forwards %s", async (_name, body, forwarded) => {
    const response = await POST(archiveRequest(body), params);

    expect(response.status).toBe(200);
    expect(controlPlaneUserFetch).toHaveBeenCalledExactlyOnceWith("/sessions/session-1/archive", {
      method: "POST",
      body: JSON.stringify(forwarded),
    });
  });

  it.each([
    ["malformed JSON", "{"],
    ["a non-list option", JSON.stringify({ discardQueuedPromptIds: "m1" })],
  ])("rejects %s without calling the control plane", async (_name, body) => {
    const response = await POST(archiveRequest(body), params);

    expect(response.status).toBe(400);
    expect(controlPlaneUserFetch).not.toHaveBeenCalled();
  });

  it("refuses an oversized body without reading it all or calling the control plane", async () => {
    const response = await POST(
      archiveRequest(JSON.stringify({ pad: "x".repeat(MAX_SESSION_ARCHIVE_REQUEST_BODY_BYTES) })),
      params
    );

    expect(response.status).toBe(413);
    expect(controlPlaneUserFetch).not.toHaveBeenCalled();
  });

  it("relays a refusal unchanged", async () => {
    controlPlaneUserFetch.mockResolvedValue(
      Response.json(
        { error: "Cannot archive a session with queued work", outcome: "skipped_queued_work" },
        { status: 409 }
      )
    );

    const response = await POST(archiveRequest(), params);

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      error: "Cannot archive a session with queued work",
      outcome: "skipped_queued_work",
    });
  });
});
