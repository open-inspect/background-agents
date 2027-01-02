import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DaytonaApiError,
  DaytonaCancelledError,
  DaytonaNotFoundError,
  type DaytonaRestClient,
  type DaytonaSandboxResponse,
} from "../daytona-rest-client";
import { SandboxSnapshotNotDeliveredError, type StopConfig } from "../provider";
import { DaytonaSandboxProvider } from "./daytona-provider";

const stopConfig: StopConfig = {
  providerObjectId: "daytona-sandbox-id",
  sessionId: "session-123",
  reason: "inactivity_timeout",
  intent: "preserve",
};

/** A client whose sandbox reports `statuses` in turn once it is asked to stop. */
function createClient(...statuses: string[]) {
  const client = {
    stopSandbox: vi.fn(async () => {}),
    getSandboxWhenStopped: vi.fn(async (): Promise<DaytonaSandboxResponse> => ({
      id: "daytona-sandbox-id",
      status: statuses.length > 1 ? (statuses.shift() as string) : statuses[0],
    })),
  };
  const provider = new DaytonaSandboxProvider(client as Partial<DaytonaRestClient> as never, {
    scmProvider: "github",
    sandboxAccessPasswordSecret: "test-secret-key",
    autoStopIntervalMinutes: 120,
  });
  return { client, provider };
}

describe("DaytonaSandboxProvider graceful shutdown", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("verifies retained state under the deadline signal", async () => {
    const { client, provider } = createClient("stopped");

    await expect(
      provider.stopSandbox({ ...stopConfig, deadlineAtMs: Date.now() + 60_000 })
    ).resolves.toEqual({ success: true });
    expect(client.stopSandbox).toHaveBeenCalledWith("daytona-sandbox-id", expect.any(AbortSignal));
    expect(client.getSandboxWhenStopped).toHaveBeenCalledWith(
      "daytona-sandbox-id",
      expect.any(AbortSignal)
    );
  });

  it("confirms a stop only once the sandbox is stopped", async () => {
    vi.useFakeTimers();
    const { client, provider } = createClient("stopping", "stopping", "stopped");

    const stopping = provider.stopSandbox(stopConfig);
    await vi.runAllTimersAsync();

    await expect(stopping).resolves.toEqual({ success: true });
    expect(client.getSandboxWhenStopped).toHaveBeenCalledTimes(3);
    expect(client.stopSandbox).toHaveBeenCalledTimes(1);
  });

  it("accepts a sandbox that was stopped already", async () => {
    const { client, provider } = createClient("stopped");
    client.stopSandbox.mockRejectedValue(new DaytonaApiError("not stoppable", 409, "CONFLICT"));

    await expect(provider.stopSandbox(stopConfig)).resolves.toEqual({ success: true });
  });

  it.each(["failed", "lost", "deleted"])(
    "does not claim graceful shutdown of a %s sandbox",
    async (status) => {
      const { client, provider } = createClient(status);
      client.stopSandbox.mockRejectedValue(new DaytonaApiError("not stoppable", 409, "CONFLICT"));

      await expect(provider.stopSandbox(stopConfig)).resolves.toEqual({
        success: false,
        error: `Sandbox state was ${status} after stop`,
      });
    }
  );

  it("explains why a sandbox from before the upgrade to v2 cannot be saved", async () => {
    const { client, provider } = createClient("stopped");

    const error = await provider
      .stopSandbox({ ...stopConfig, providerObjectId: "cdfbed00-968f-4103-998a-a26258efab42" })
      .catch((reason: unknown) => reason);

    // The session shows the text of this error only; any other reads as an unknown outcome.
    expect(error).toBeInstanceOf(SandboxSnapshotNotDeliveredError);
    expect(error).toHaveProperty("message", expect.stringContaining("created on Daytona v0"));
    expect(client.stopSandbox).not.toHaveBeenCalled();
  });

  it("does not claim graceful shutdown when the sandbox is missing", async () => {
    const { client, provider } = createClient("stopped");
    client.stopSandbox.mockRejectedValue(new DaytonaNotFoundError("not found"));

    await expect(provider.stopSandbox(stopConfig)).resolves.toMatchObject({ success: false });
  });

  it("does not claim graceful shutdown when the deadline passes first", async () => {
    const { client, provider } = createClient("stopping");
    client.getSandboxWhenStopped.mockRejectedValue(new DaytonaCancelledError());

    await expect(provider.stopSandbox(stopConfig)).rejects.toMatchObject({
      errorType: "transient",
      message: expect.stringContaining("Failed to stop Daytona sandbox"),
    });
  });
});
