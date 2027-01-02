import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyDaytonaError,
  createDaytonaSandbox,
  DAYTONA_START_BUDGET_MS,
  DAYTONA_START_TIMEOUT_SECONDS,
  daytonaResources,
  startDaytonaSandbox,
  waitUntilDaytonaSandboxRuns,
} from "./daytona-lifecycle";
import {
  DaytonaApiError,
  DaytonaNotFoundError,
  TIMEOUT_CREATE_MS,
  TIMEOUT_START_MS,
  type DaytonaCreateSandboxParams,
  type DaytonaRestClient,
  type DaytonaSandboxResponse,
} from "./daytona-rest-client";
import { DEFAULT_CONNECTING_TIMEOUT_CONFIG } from "./lifecycle/decisions";
import { RequestDeadlineError } from "./request-deadline";

const ID = "sbx_1";
const PARAMS = { name: "sandbox-1", idempotency_key: "key-1" } as DaytonaCreateSandboxParams;

const lostResponse = () => new RequestDeadlineError("daytona", "POST /sandboxes", 30_000);
const apiError = (status: number, code: string) =>
  new DaytonaApiError(`Daytona API error ${status}: ${code}`, status, code);

type Read = Partial<DaytonaSandboxResponse> | Error;

/** A client whose reads follow a script; the last one repeats. */
function scriptedClient(reads: Read[] = []) {
  let next = 0;
  const client = {
    createSandbox: vi.fn(async (): Promise<DaytonaSandboxResponse> => ({
      id: ID,
      status: "running",
    })),
    startSandbox: vi.fn(async () => ({ version: 8 })),
    stopSandbox: vi.fn(async () => {}),
    getSandbox: vi.fn(async (): Promise<DaytonaSandboxResponse> => {
      const read = reads[Math.min(next++, reads.length - 1)];
      if (read instanceof Error) throw read;
      return { id: ID, status: "running", ...read };
    }),
  };
  return { ...client, asClient: client as unknown as DaytonaRestClient };
}

/** Settle a flow that waits between requests, without waiting for real. */
async function settle<T>(flow: Promise<T>): Promise<T | Error> {
  const outcome = flow.catch((error: Error) => error);
  await vi.runAllTimersAsync();
  return await outcome;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("the start budget", () => {
  // The watchdog fails a session whose sandbox has not connected. A sandbox
  // that Daytona could still start after that would run for nobody.
  it("ends after Daytona's own timeout and before the connect watchdog", () => {
    expect(DAYTONA_START_TIMEOUT_SECONDS * 1000).toBeLessThan(DAYTONA_START_BUDGET_MS);
    // The last request may be sent just before the budget ends.
    const lastRequestMs = Math.max(TIMEOUT_CREATE_MS, TIMEOUT_START_MS);
    expect(DAYTONA_START_BUDGET_MS + lastRequestMs).toBeLessThan(
      DEFAULT_CONNECTING_TIMEOUT_CONFIG.timeoutMs
    );
  });
});

describe("createDaytonaSandbox", () => {
  const create = (client: ReturnType<typeof scriptedClient>) =>
    createDaytonaSandbox(client.asClient, Date.now() + DAYTONA_START_BUDGET_MS, PARAMS);

  it("repeats the same request after a lost response", async () => {
    const client = scriptedClient();
    client.createSandbox.mockRejectedValueOnce(lostResponse());
    client.createSandbox.mockRejectedValueOnce(apiError(503, "SERVICE_UNAVAILABLE"));

    await expect(settle(create(client))).resolves.toMatchObject({
      id: ID,
    });
    expect(client.createSandbox.mock.calls).toEqual([[PARAMS], [PARAMS], [PARAMS]]);
  });

  it("gives up after three lost responses", async () => {
    const client = scriptedClient();
    client.createSandbox.mockRejectedValue(lostResponse());

    await expect(settle(create(client))).resolves.toBeInstanceOf(RequestDeadlineError);
    expect(client.createSandbox).toHaveBeenCalledTimes(3);
  });

  it.each([apiError(400, "BAD_REQUEST"), apiError(429, "LIMIT_EXCEEDED")])(
    "never repeats a refused create (%s)",
    async (refusal) => {
      const client = scriptedClient();
      client.createSandbox.mockRejectedValue(refusal);

      await expect(settle(create(client))).resolves.toBe(refusal);
      expect(client.createSandbox).toHaveBeenCalledTimes(1);
    }
  );
});

describe("waitUntilDaytonaSandboxRuns", () => {
  const wait = (client: DaytonaRestClient) =>
    settle(waitUntilDaytonaSandboxRuns(client, ID, Date.now() + DAYTONA_START_BUDGET_MS));

  it("follows a create through the queue, whatever one read does", async () => {
    const client = scriptedClient([
      { status: "queued" },
      lostResponse(),
      { status: "assigned" },
      apiError(429, "RATE_LIMITED"),
      { status: "booting" },
      { status: "running", version: 5 },
    ]);

    await expect(wait(client.asClient)).resolves.toMatchObject({ status: "running", version: 5 });
  });

  it.each([
    ["queue_timed_out", "transient", /no free capacity for the sandbox within 180 seconds/],
    ["boot_timed_out", "transient", /is failed \(boot_timed_out\)/],
    ["entrypoint not found", "permanent", /is failed \(entrypoint not found\)/],
  ])("explains a create that failed with %s", async (error, errorType, message) => {
    const client = scriptedClient([{ status: "queued" }, { status: "failed", error }]);

    await expect(wait(client.asClient)).resolves.toMatchObject({
      name: "DaytonaSandboxGoneError",
      errorType,
      message: expect.stringMatching(message),
    });
  });

  it("gives up on a sandbox that never runs, and never reads an unknown status as running", async () => {
    const client = scriptedClient([{ status: "a-status-from-the-future" }]);
    const startedAtMs = Date.now();

    await expect(wait(client.asClient)).resolves.toMatchObject({
      errorType: "transient",
      message: "Daytona did not start the sandbox in time (last status: a-status-from-the-future)",
    });
    expect(Date.now() - startedAtMs).toBeGreaterThanOrEqual(DAYTONA_START_BUDGET_MS);
    expect(Date.now() - startedAtMs).toBeLessThan(DAYTONA_START_BUDGET_MS + 5_000);
  });
});

describe("startDaytonaSandbox", () => {
  const start = (client: DaytonaRestClient) => settle(startDaytonaSandbox(client, ID));

  it("ignores reads that are older than the accepted start", async () => {
    const client = scriptedClient([
      { status: "running", start_pending: false, version: 5 },
      { status: "stopped", start_pending: false, version: 7 },
      { status: "running", start_pending: true, version: 0 },
      { status: "assigned", start_pending: true, version: 8 },
      { status: "running", start_pending: false, version: 11 },
    ]);

    await expect(start(client.asClient)).resolves.toEqual({
      sandbox: { id: ID, status: "running", start_pending: false, version: 11 },
      wasRunning: false,
    });
    expect(client.startSandbox).toHaveBeenCalledExactlyOnceWith(ID, 180);
    expect(client.stopSandbox).not.toHaveBeenCalled();
  });

  it("leaves a sandbox alone that runs already", async () => {
    const client = scriptedClient([{ status: "running", start_pending: false, version: 5 }]);
    client.startSandbox.mockRejectedValue(apiError(409, "CONFLICT"));

    await expect(start(client.asClient)).resolves.toMatchObject({ wasRunning: true });
    expect(client.startSandbox).toHaveBeenCalledTimes(1);
    expect(client.stopSandbox).not.toHaveBeenCalled();
  });

  it("follows a pending start instead of sending another one", async () => {
    const client = scriptedClient([
      { status: "stopped", start_pending: true, version: 7 },
      { status: "assigned", start_pending: true, version: 8 },
      { status: "running", start_pending: false, version: 11 },
    ]);
    // The first start got through, but its response was lost.
    client.startSandbox.mockRejectedValueOnce(lostResponse());
    client.startSandbox.mockRejectedValueOnce(apiError(409, "CONFLICT"));

    await expect(start(client.asClient)).resolves.toMatchObject({
      sandbox: { version: 11 },
      wasRunning: false,
    });
    expect(client.startSandbox).toHaveBeenCalledTimes(2);
  });

  it("does not read a pending start as cancelled when a later read is older", async () => {
    const client = scriptedClient([
      { status: "stopped", start_pending: true, version: 8 },
      { status: "stopped", start_pending: false, version: 7 },
      { status: "running", start_pending: false, version: 11 },
    ]);
    client.startSandbox.mockRejectedValueOnce(lostResponse());
    client.startSandbox.mockRejectedValueOnce(apiError(409, "CONFLICT"));

    await expect(start(client.asClient)).resolves.toMatchObject({ sandbox: { version: 11 } });
    expect(client.stopSandbox).not.toHaveBeenCalled();
  });

  it("sends no start after its budget, however slow the answers are", async () => {
    const client = scriptedClient();
    const startedAtMs = Date.now();
    const sentAtMs: number[] = [];
    client.startSandbox.mockImplementation(async () => {
      sentAtMs.push(Date.now() - startedAtMs);
      await new Promise((resolve) => setTimeout(resolve, TIMEOUT_START_MS - 1_000));
      throw sentAtMs.length <= 6 ? apiError(409, "DISK_NOT_READY") : lostResponse();
    });

    await expect(start(client.asClient)).resolves.toBeInstanceOf(RequestDeadlineError);
    expect(sentAtMs).toHaveLength(7);
    expect(Math.max(...sentAtMs)).toBeLessThan(DAYTONA_START_BUDGET_MS);
    // The start whose answer got lost may still be waiting for capacity.
    expect(client.stopSandbox).toHaveBeenCalledExactlyOnceWith(ID);
  });

  it("asks again while the disk is still being saved", async () => {
    const client = scriptedClient([{ status: "running", start_pending: false, version: 11 }]);
    client.startSandbox.mockRejectedValueOnce(apiError(409, "DISK_NOT_READY"));
    client.startSandbox.mockRejectedValueOnce(apiError(409, "DISK_NOT_READY"));

    await expect(start(client.asClient)).resolves.toMatchObject({ wasRunning: false });
    expect(client.startSandbox).toHaveBeenCalledTimes(3);
  });

  it("explains a start that found no capacity, and does not repeat it", async () => {
    const client = scriptedClient([
      { status: "stopped", start_pending: true, version: 8 },
      { status: "stopped", start_pending: false, last_error: "QUEUE_TIMEOUT", version: 9 },
    ]);

    await expect(start(client.asClient)).resolves.toMatchObject({
      errorType: "transient",
      message: expect.stringMatching(
        /no free capacity to start the sandbox within 180 seconds. Its files are unchanged/
      ),
    });
    expect(client.startSandbox).toHaveBeenCalledTimes(1);
  });

  it("cancels a start that is still pending when it gives up", async () => {
    const client = scriptedClient([{ status: "assigned", start_pending: true, version: 8 }]);

    await expect(start(client.asClient)).resolves.toMatchObject({
      errorType: "transient",
      message: "Daytona did not start the sandbox in time (last status: assigned)",
    });
    expect(client.stopSandbox).toHaveBeenCalledExactlyOnceWith(ID);
  });

  it("keeps the reason of a failed start when the cancel fails too", async () => {
    const client = scriptedClient([{ status: "assigned", start_pending: true, version: 8 }]);
    client.stopSandbox.mockRejectedValue(apiError(500, "INTERNAL"));

    await expect(start(client.asClient)).resolves.toMatchObject({
      message: expect.stringContaining("did not start the sandbox in time"),
    });
  });

  it("never repeats a start that a limit refused", async () => {
    const client = scriptedClient();
    const refusal = apiError(429, "LIMIT_EXCEEDED");
    client.startSandbox.mockRejectedValue(refusal);

    await expect(start(client.asClient)).resolves.toBe(refusal);
    expect(client.startSandbox).toHaveBeenCalledTimes(1);
  });

  it.each(["failed", "lost", "deleting", "deleted"])(
    "says that a %s sandbox is gone, and has nothing to cancel",
    async (status) => {
      const client = scriptedClient([{ status }]);
      client.startSandbox.mockRejectedValue(apiError(409, "CONFLICT"));

      await expect(start(client.asClient)).resolves.toMatchObject({
        name: "DaytonaSandboxGoneError",
        message: `The Daytona sandbox is ${status}`,
      });
      expect(client.stopSandbox).not.toHaveBeenCalled();
    }
  );
});

describe("daytonaResources", () => {
  it("maps a resource request, and reserves a default for none", () => {
    expect(daytonaResources(undefined)).toEqual({ memory_mib: 2048 });
    expect(daytonaResources({ cpuCores: null, memoryMib: null })).toEqual({ memory_mib: 2048 });
    expect(daytonaResources({ cpuCores: 1.5, memoryMib: 8192 })).toEqual({
      cpu: 1.5,
      memory_mib: 8192,
    });
  });
});

describe("classifyDaytonaError", () => {
  it.each([
    [apiError(429, "RATE_LIMITED"), "transient"],
    [apiError(500, "INTERNAL"), "transient"],
    [apiError(503, "SERVICE_UNAVAILABLE"), "transient"],
    [lostResponse(), "transient"],
    [new TypeError("fetch failed"), "transient"],
    [apiError(429, "LIMIT_EXCEEDED"), "permanent"],
    [apiError(401, "UNAUTHORIZED"), "permanent"],
    [new DaytonaNotFoundError("Daytona API error 404", "IMAGE_NOT_FOUND"), "permanent"],
  ])("classifies %s as %s", (error, errorType) => {
    expect(classifyDaytonaError("Failed to create", error)).toMatchObject({
      name: "SandboxProviderError",
      errorType,
      message: `Failed to create: ${error.message}`,
      cause: error,
    });
  });
});
