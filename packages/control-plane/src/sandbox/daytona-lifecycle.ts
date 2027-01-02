/**
 * Lifecycle steps shared by everything that drives Daytona resources: the
 * idempotent create, following a create or a start until the sandbox runs,
 * the cadence a flow re-reads a resource at, and the classification a Daytona
 * failure carries into the control plane.
 */

import type { SandboxResources } from "@open-inspect/shared/types/integrations";
import { createLogger } from "../logger";
import {
  DaytonaApiError,
  DaytonaCancelledError,
  DaytonaNotFoundError,
  delayUnlessCancelled,
  type DaytonaCreateSandboxParams,
  type DaytonaRestClient,
  type DaytonaSandboxResponse,
} from "./daytona-rest-client";
import { SandboxProviderError } from "./provider";

const log = createLogger("daytona-lifecycle");

/**
 * How long Daytona may take to place and boot a sandbox. A create or a start
 * without free capacity waits in Daytona's queue, by default for up to a day.
 */
export const DAYTONA_START_TIMEOUT_SECONDS = 180;

/**
 * How long a flow follows a create or a start. Longer than Daytona's own
 * timeout, so that its answer arrives first. No create or start is sent after
 * it, and one that is still in flight ends before the connect watchdog
 * (DEFAULT_CONNECTING_TIMEOUT_CONFIG), so that a session never gives up on a
 * sandbox that Daytona may still start.
 */
export const DAYTONA_START_BUDGET_MS = 195_000;

/** How often a flow waiting on a Daytona resource re-reads its state. */
export const LIFECYCLE_POLL_INTERVAL_MS = 2_000;
/** First pause of a start, which usually takes a second; later ones double up to the interval. */
const FIRST_START_POLL_MS = 250;

const LOST_RESPONSE_ATTEMPTS = 3;
const LOST_RESPONSE_DELAY_MS = 1_000;

/** Reserved for a sandbox whose scope asks for nothing. It can use more than it reserves. */
const DEFAULT_MEMORY_MIB = 2048;

const GONE_STATUSES: ReadonlySet<string> = new Set(["failed", "lost", "deleting", "deleted"]);
const RESTING_STATUSES: ReadonlySet<string> = new Set(["stopped", "paused"]);

/** Whether a sandbox has failed or is deleted, and can never run again. */
export function isGoneStatus(status: string): boolean {
  return GONE_STATUSES.has(status);
}

/** The sandbox has failed or is deleted, and can never run again. */
export class DaytonaSandboxGoneError extends SandboxProviderError {
  constructor(message: string, errorType: "transient" | "permanent" = "permanent") {
    super(message, errorType);
    this.name = "DaytonaSandboxGoneError";
  }
}

/** The create fields for a scope's resource request. */
export function daytonaResources(
  resources: SandboxResources | undefined
): Pick<DaytonaCreateSandboxParams, "cpu" | "memory_mib"> {
  return {
    memory_mib: resources?.memoryMib ?? DEFAULT_MEMORY_MIB,
    ...(resources?.cpuCores ? { cpu: resources.cpuCores } : {}),
  };
}

/**
 * Create a sandbox, repeating the request when its response is lost: the
 * idempotency key makes Daytona answer a repeat with the first sandbox.
 */
export function createDaytonaSandbox(
  client: DaytonaRestClient,
  deadlineAtMs: number,
  params: DaytonaCreateSandboxParams
): Promise<DaytonaSandboxResponse> {
  return repeatLostRequest("create", deadlineAtMs, () => client.createSandbox(params));
}

/** A sandbox that runs, and whether it ran before it was asked to start. */
interface DaytonaStartedSandbox {
  sandbox: DaytonaSandboxResponse;
  wasRunning: boolean;
}

/** Start a stopped sandbox and follow it until it runs, or cancel the start and say why. */
export async function startDaytonaSandbox(
  client: DaytonaRestClient,
  sandboxId: string
): Promise<DaytonaStartedSandbox> {
  try {
    return await requestStart(client, sandboxId);
  } catch (error) {
    if (!(error instanceof DaytonaNotFoundError || error instanceof DaytonaSandboxGoneError)) {
      await withdrawDaytonaSandbox(client, sandboxId, "stop");
    }
    throw error;
  }
}

/**
 * The start is the first request rather than a read, because a read can still
 * show a sandbox running for a moment after it has stopped.
 */
async function requestStart(
  client: DaytonaRestClient,
  sandboxId: string
): Promise<DaytonaStartedSandbox> {
  const deadlineAtMs = Date.now() + DAYTONA_START_BUDGET_MS;
  for (;;) {
    let conflict: DaytonaApiError;
    try {
      const { version } = await repeatLostRequest("start", deadlineAtMs, () =>
        client.startSandbox(sandboxId, DAYTONA_START_TIMEOUT_SECONDS)
      );
      const sandbox = await waitUntilDaytonaSandboxRuns(client, sandboxId, deadlineAtMs, version);
      return { sandbox, wasRunning: false };
    } catch (error) {
      if (!(error instanceof DaytonaApiError && error.status === 409)) throw error;
      conflict = error;
    }

    // The sandbox runs, an earlier start of it is pending, it can never start
    // again, or its disk is still being saved after a stop. Only the last one
    // is worth asking again for.
    if (conflict.code !== "DISK_NOT_READY") {
      const current = await client.getSandbox(sandboxId);
      assertNotGone(current);
      if (current.start_pending || current.status === "running") {
        const sandbox = await waitUntilDaytonaSandboxRuns(
          client,
          sandboxId,
          deadlineAtMs,
          current.version ?? 0
        );
        return { sandbox, wasRunning: !current.start_pending };
      }
    }
    await delayUnlessCancelled(LIFECYCLE_POLL_INTERVAL_MS);
    if (Date.now() >= deadlineAtMs) throw conflict;
  }
}

/**
 * Follow a created or started sandbox until it runs, or say why it will not.
 *
 * `startVersion` is a version at which the start was already accepted. A read
 * below it is older than the start, so it decides nothing.
 */
export async function waitUntilDaytonaSandboxRuns(
  client: DaytonaRestClient,
  sandboxId: string,
  deadlineAtMs: number,
  startVersion = 0
): Promise<DaytonaSandboxResponse> {
  let lastStatus = "unknown";
  let pauseMs = FIRST_START_POLL_MS;
  for (;;) {
    const sandbox = await client.getSandbox(sandboxId).catch((error: unknown) => {
      // One unreachable read says nothing about the sandbox.
      if (isDaytonaUnavailable(error)) return null;
      throw error;
    });
    if (sandbox && (sandbox.version ?? startVersion) >= startVersion) {
      lastStatus = sandbox.status;
      if (sandbox.status === "running" && !sandbox.start_pending) return sandbox;
      assertStillStarting(sandbox);
    }
    if (Date.now() >= deadlineAtMs) {
      throw new SandboxProviderError(
        `Daytona did not start the sandbox in time (last status: ${lastStatus})`,
        "transient"
      );
    }
    await delayUnlessCancelled(pauseMs);
    pauseMs = Math.min(pauseMs * 2, LIFECYCLE_POLL_INTERVAL_MS);
  }
}

/**
 * Best-effort end of a sandbox nobody waits for any more; never masks the
 * original error. A stop also cancels a start that is still pending, and a
 * delete a create.
 */
export async function withdrawDaytonaSandbox(
  client: DaytonaRestClient,
  sandboxId: string,
  action: "stop" | "delete"
): Promise<void> {
  try {
    await (action === "stop" ? client.stopSandbox(sandboxId) : client.deleteSandbox(sandboxId));
  } catch (error) {
    if (error instanceof DaytonaNotFoundError) return;
    log.warn("daytona.withdraw_failed", {
      action,
      daytona_sandbox_id: sandboxId,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function assertNotGone(sandbox: DaytonaSandboxResponse): void {
  if (!isGoneStatus(sandbox.status)) return;
  if (sandbox.error === "queue_timed_out") {
    throw new DaytonaSandboxGoneError(
      `Daytona had no free capacity for the sandbox within ${DAYTONA_START_TIMEOUT_SECONDS} seconds. Try again in a few minutes`,
      "transient"
    );
  }
  throw new DaytonaSandboxGoneError(
    `The Daytona sandbox is ${sandbox.status}${sandbox.error ? ` (${sandbox.error})` : ""}`,
    sandbox.error === "boot_timed_out" ? "transient" : "permanent"
  );
}

function assertStillStarting(sandbox: DaytonaSandboxResponse): void {
  assertNotGone(sandbox);
  if (!RESTING_STATUSES.has(sandbox.status) || sandbox.start_pending) return;
  throw new SandboxProviderError(
    sandbox.last_error === "QUEUE_TIMEOUT"
      ? `Daytona had no free capacity to start the sandbox within ${DAYTONA_START_TIMEOUT_SECONDS} seconds. Its files are unchanged. Try again in a few minutes`
      : `The Daytona sandbox is ${sandbox.status} again, so its start was cancelled`,
    "transient"
  );
}

/** Only for a request that is safe to repeat. */
async function repeatLostRequest<T>(
  operation: string,
  deadlineAtMs: number,
  request: () => Promise<T>
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      if (attempt >= LOST_RESPONSE_ATTEMPTS || !isLostDaytonaResponse(error)) throw error;
      log.warn("daytona.request_retry", {
        operation,
        attempt,
        error: error instanceof Error ? error.message : String(error),
      });
      await delayUnlessCancelled(LOST_RESPONSE_DELAY_MS * attempt);
      if (Date.now() >= deadlineAtMs) throw error;
    }
  }
}

/** A failed request that cannot prove whether Daytona applied it. */
export function isLostDaytonaResponse(error: unknown): boolean {
  if (error instanceof DaytonaApiError) return error.status >= 500;
  if (error instanceof DaytonaCancelledError) return true;
  return SandboxProviderError.isTransientNetworkError(error);
}

/**
 * A failed call that says nothing about the resource it asked for. A reached
 * limit (`LIMIT_EXCEEDED`) is a 429 too, but it does not pass by itself.
 */
export function isDaytonaUnavailable(error: unknown): boolean {
  if (error instanceof DaytonaApiError && error.status === 429) {
    return error.code !== "LIMIT_EXCEEDED";
  }
  return isLostDaytonaResponse(error);
}

/** The control-plane classification of a failed Daytona call. */
export function classifyDaytonaError(message: string, error: unknown): SandboxProviderError {
  if (error instanceof SandboxProviderError) return error;
  const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
  return new SandboxProviderError(
    `${message}${detail}`,
    isDaytonaUnavailable(error) ? "transient" : "permanent",
    error instanceof Error ? error : undefined
  );
}
