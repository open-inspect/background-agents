/**
 * Direct REST client for the Daytona v2 sandbox, image and toolbox APIs.
 *
 * Calls Daytona's REST API with native fetch() from Cloudflare Workers. Bearer
 * token auth, per-operation timeouts, and a caller signal composed with every
 * one of them so a multi-request flow (create, wait, capture, poll) can be
 * bounded as a whole. Requests and responses keep Daytona's own field names.
 *
 * Two transports live here. The sandbox and image APIs share `apiUrl`; the
 * toolbox is a per-sandbox proxy whose base URL the sandbox itself reports,
 * and whose paths are prefixed with the sandbox id.
 */

import { createLogger } from "../logger";
import { RequestDeadlineError, withRequestDeadline } from "./request-deadline";
import { scrubEnvValues } from "./scrub-env-values";
import { z } from "zod";

const log = createLogger("daytona-rest-client");

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export const DEFAULT_DAYTONA_API_URL = "https://api.daytona.com";

export interface DaytonaRestConfig {
  /** Daytona v2 API base URL, as `resolveDaytonaApiUrl` returns it */
  apiUrl: string;
  /** Bearer token for Daytona API auth */
  apiKey: string;
  /** Region for new sandboxes; the account's default region when absent */
  target?: string;
  /**
   * Image name for fresh sandboxes. Absent on a deployment that only
   * finalizes or reclaims resources a previous configuration created, so it
   * is required at the create call rather than at construction.
   */
  baseSnapshot?: string;
}

/**
 * The API base URL, unless a `DAYTONA_API_URL` setting names another one.
 *
 * Older releases needed the URL of a Daytona v0 API there. Ignoring it would
 * move a deployment to v2 unnoticed, and would send the key of a self-hosted
 * Daytona to Daytona's cloud.
 */
export function resolveDaytonaApiUrl(setting: string | undefined): string {
  const value = setting?.trim();
  if (value && trimTrailingSlashes(value) !== DEFAULT_DAYTONA_API_URL) {
    throw new Error(
      `DAYTONA_API_URL must be ${DEFAULT_DAYTONA_API_URL} or unset, because Open-Inspect uses Daytona v2 only. ` +
        "See docs/DAYTONA_SANDBOX_PROVIDER.md#upgrade-from-daytona-v0"
    );
  }
  return DEFAULT_DAYTONA_API_URL;
}

// ---------------------------------------------------------------------------
// Per-operation timeouts (ms)
// ---------------------------------------------------------------------------

/** A create answers within seconds, whether or not the sandbox runs by then. */
export const TIMEOUT_CREATE_MS = 30_000;
export const TIMEOUT_START_MS = 30_000;
const TIMEOUT_STOP_MS = 30_000;
const TIMEOUT_DELETE_MS = 30_000;
const TIMEOUT_GET_MS = 15_000;
const TIMEOUT_PREVIEW_URL_MS = 15_000;
const TIMEOUT_IMAGE_MS = 30_000;
const TIMEOUT_TOOLBOX_MS = 30_000;

/** How long Daytona holds one read of a sandbox that has not stopped yet. */
const STOPPED_HOLD_MS = 20_000;

const IMAGE_PAGE_SIZE = 200;

/** Longest provider error text kept on an error message. */
const MAX_ERROR_BODY_CHARS = 300;

// ---------------------------------------------------------------------------
// Response types
// ---------------------------------------------------------------------------

/**
 * Optional metadata read leniently: a field Daytona reports in an unexpected
 * shape must not fail the lifecycle read that carries it, because `id` and
 * `status` are what the caller acts on.
 */
const optionalString = z.string().nullish().catch(undefined);

export const daytonaSandboxResponseSchema = z.object({
  id: z.string(),
  /** Kept verbatim, so that a status this client does not know is never read as `running`. */
  status: z.string(),
  labels: z.record(z.string(), z.string()).nullish().catch(undefined),
  /** Why the sandbox is `failed`, such as `queue_timed_out`. */
  error: optionalString,
  /** An accepted start is still waiting for capacity, or booting. */
  start_pending: z.boolean().nullish().catch(undefined),
  /** Why the last accepted start ended without running the sandbox, such as `QUEUE_TIMEOUT`. */
  last_error: optionalString,
  /** Grows with every change. `0` marks a read whose status may be older than its version. */
  version: z.number().nullish().catch(undefined),
  lifecycle_policy: z.object({ timeout_at: optionalString }).nullish().catch(undefined),
  toolbox_proxy_url: optionalString,
});

export type DaytonaSandboxResponse = z.infer<typeof daytonaSandboxResponseSchema>;

const daytonaSandboxPageSchema = z.object({ sandboxes: z.array(daytonaSandboxResponseSchema) });

const daytonaStartResponseSchema = z.object({
  /** Reads of the sandbox with a lower version are older than this start. */
  version: z.number(),
});

export type DaytonaStartResponse = z.infer<typeof daytonaStartResponseSchema>;

const daytonaImageResponseSchema = z.object({
  id: z.string(),
  name: optionalString,
  status: z.string(),
  error: optionalString,
  created_at: optionalString,
});

export type DaytonaImageResponse = z.infer<typeof daytonaImageResponseSchema>;

const daytonaImagePageSchema = z.object({
  images: z.array(daytonaImageResponseSchema),
  next_cursor: z.string().nullish(),
});

const daytonaSignedPreviewUrlResponseSchema = z.object({ url: z.string() });

export type DaytonaSignedPreviewUrlResponse = z.infer<typeof daytonaSignedPreviewUrlResponseSchema>;

const daytonaProcessSchema = z.object({ id: z.string() });

export type DaytonaProcess = z.infer<typeof daytonaProcessSchema>;

const daytonaProcessExitSchema = z.object({
  /** Absent while the process is still running. */
  exitCode: z.number().nullish().catch(undefined),
});

export type DaytonaProcessExit = z.infer<typeof daytonaProcessExitSchema>;

const daytonaErrorBodySchema = z.object({ code: z.string(), message: z.string() });

// ---------------------------------------------------------------------------
// Request types
// ---------------------------------------------------------------------------

export interface DaytonaLifecyclePolicy {
  /** Wall-clock lifetime of one run. Daytona's own default is five minutes. */
  timeout_seconds: number;
  on_timeout: "stop" | "delete";
  /** Seconds without a request before `on_idle_timeout`; `-1` never. */
  idle_expiry_seconds: number;
  on_idle_timeout?: "stop";
  /** Whether a request to one of its ports starts a stopped sandbox. */
  wake_on_request: boolean;
}

export interface DaytonaCreateSandboxParams {
  name: string;
  image: string;
  /** Repeating a create with the same key and body answers with the same sandbox. */
  idempotency_key: string;
  env: Record<string, string>;
  labels: Record<string, string>;
  /** Reserved CPU cores and memory. A sandbox can use more than it reserves. */
  cpu?: number;
  memory_mib?: number;
  region_id?: string;
  /** Whether the sandbox can be stopped and started again with its disk. */
  persistent: boolean;
  lifecycle_policy: DaytonaLifecyclePolicy;
  /** How long Daytona may take to place and boot the sandbox before the create fails. */
  create_timeout_seconds: number;
}

/** Images by name prefix, or the one of a given name that was captured from a given sandbox. */
export type DaytonaImageFilter = { name_prefix: string } | { name: string; sandbox_id: string };

/** One sandbox's toolbox endpoint: its proxy base URL and its own id. */
export interface DaytonaToolboxTarget {
  sandboxId: string;
  /** A base URL `daytonaToolboxTarget` has checked. */
  baseUrl: string;
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Thrown when a multi-request Daytona flow is cancelled: the caller's budget
 * ran out during or between two of its requests.
 */
export class DaytonaCancelledError extends Error {
  constructor() {
    super("Daytona operation cancelled before it completed");
    this.name = "DaytonaCancelledError";
  }
}

/** Thrown when Daytona returns 404 — the resource no longer exists. */
export class DaytonaNotFoundError extends Error {
  constructor(
    message: string,
    public readonly code?: string
  ) {
    super(message);
    this.name = "DaytonaNotFoundError";
  }
}

/**
 * Non-404 Daytona API error. Carries the HTTP status and Daytona's own error
 * code for classification.
 *
 * The message never carries the request body: command text, stdin payloads
 * and create envs pass through this client, and an error message reaches
 * structured logs and failure tooltips. Response text is truncated and has
 * the API key and the create env redacted out of it.
 */
export class DaytonaApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly code?: string
  ) {
    super(message);
    this.name = "DaytonaApiError";
  }
}

// ---------------------------------------------------------------------------
// Resource ids and names
// ---------------------------------------------------------------------------

/**
 * Whether a stored id is from a time when the deployment ran on Daytona v0,
 * whose ids are UUIDs. Nothing with such an id exists on v2.
 */
export function isDaytonaV0Id(id: string): boolean {
  return /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id);
}

/**
 * The provider-side name of a build's source sandbox or captured image.
 *
 * Derived from the immutable build id so an uncertain create or capture can
 * be reconciled by name alone, and hashed so the name stays inside Daytona's
 * charset whatever a scope id contains — a nested owner, a long identity, or
 * a character no provider name accepts. Full scope identity travels in labels
 * and in D1, never in this name.
 */
export async function daytonaBuildResourceName(
  kind: "source" | "image",
  buildId: string
): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(buildId));
  const hex = Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `oi-${kind}-${hex.slice(0, 24)}`;
}

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

type DaytonaMethod = "DELETE" | "GET" | "POST";

interface DaytonaRequest {
  method: DaytonaMethod;
  path: string;
  timeoutMs: number;
  body?: unknown;
  signal?: AbortSignal;
  /** Transport base URL; defaults to the sandbox/image API. */
  baseUrl?: string;
  /** Runs over a provider error text before it is shortened and kept on the thrown error. */
  redact?: (text: string) => string;
}

export class DaytonaRestClient {
  private readonly baseUrl: string;

  constructor(public readonly config: DaytonaRestConfig) {
    if (!config.apiUrl) {
      throw new Error("DaytonaRestClient requires apiUrl");
    }
    if (!config.apiKey) {
      throw new Error("DaytonaRestClient requires apiKey");
    }

    this.baseUrl = trimTrailingSlashes(config.apiUrl);
  }

  // -----------------------------------------------------------------------
  // Configuration
  // -----------------------------------------------------------------------

  /**
   * The configured base image. Only creates need one, so a cleanup-only
   * deployment can hold credentials without a current base image.
   */
  requireBaseSnapshot(): string {
    const baseSnapshot = this.config.baseSnapshot;
    if (!baseSnapshot) {
      throw new Error("DAYTONA_BASE_SNAPSHOT is required to create Daytona sandboxes");
    }
    return baseSnapshot;
  }

  // -----------------------------------------------------------------------
  // Sandbox lifecycle
  // -----------------------------------------------------------------------

  /** An accepted create is not a running sandbox: without free capacity it waits in a queue. */
  async createSandbox(
    params: DaytonaCreateSandboxParams,
    signal?: AbortSignal
  ): Promise<DaytonaSandboxResponse> {
    const startMs = Date.now();
    try {
      return await this.requestJson(daytonaSandboxResponseSchema, {
        method: "POST",
        path: "/sandboxes",
        timeoutMs: TIMEOUT_CREATE_MS,
        body: params,
        signal,
        redact: (text) => scrubEnvValues(text, params.env),
      });
    } finally {
      log.info("daytona.create_sandbox", {
        duration_ms: Date.now() - startMs,
        sandbox_name: params.name,
      });
    }
  }

  async getSandbox(id: string, signal?: AbortSignal): Promise<DaytonaSandboxResponse> {
    return this.requestJson(daytonaSandboxResponseSchema, {
      method: "GET",
      path: `/sandboxes/${encodeURIComponent(id)}`,
      timeoutMs: TIMEOUT_GET_MS,
      signal,
    });
  }

  /**
   * Read a sandbox as soon as it is `stopped` or can no longer get there, and
   * after STOPPED_HOLD_MS at the latest. A plain read can still say `stopping`
   * for a moment after the stop is complete.
   */
  async getSandboxWhenStopped(id: string, signal?: AbortSignal): Promise<DaytonaSandboxResponse> {
    return this.requestJson(daytonaSandboxResponseSchema, {
      method: "GET",
      path: `/sandboxes/${encodeURIComponent(id)}?wait_exact=stopped&timeout_ms=${STOPPED_HOLD_MS}`,
      timeoutMs: STOPPED_HOLD_MS + TIMEOUT_GET_MS,
      signal,
    });
  }

  /**
   * Sandboxes that carry every one of `labels`. The index trails the sandboxes
   * by a few seconds, so read a match again by id before acting on its status.
   */
  async findSandboxesByLabels(
    labels: Record<string, string>,
    signal?: AbortSignal
  ): Promise<DaytonaSandboxResponse[]> {
    const page = await this.requestJson(daytonaSandboxPageSchema, {
      method: "GET",
      path: `/sandboxes/search?${new URLSearchParams({ labels: JSON.stringify(labels) })}`,
      timeoutMs: TIMEOUT_GET_MS,
      signal,
    });
    return page.sandboxes;
  }

  /**
   * Ask for a stopped sandbox to run again. Acceptance only puts the start in
   * line for capacity: the sandbox reports `start_pending` until it runs, and
   * returns to `stopped` if it was not placed within `queueTimeoutSeconds`.
   */
  async startSandbox(
    id: string,
    queueTimeoutSeconds: number,
    signal?: AbortSignal
  ): Promise<DaytonaStartResponse> {
    return this.requestJson(daytonaStartResponseSchema, {
      method: "POST",
      path: `/sandboxes/${encodeURIComponent(id)}/start`,
      timeoutMs: TIMEOUT_START_MS,
      body: { queue_timeout_seconds: queueTimeoutSeconds },
      signal,
    });
  }

  /** Stops a running sandbox, and cancels a start that is still pending. */
  async stopSandbox(id: string, signal?: AbortSignal): Promise<void> {
    await this.requestVoid({
      method: "POST",
      path: `/sandboxes/${encodeURIComponent(id)}/stop`,
      timeoutMs: TIMEOUT_STOP_MS,
      signal,
    });
  }

  async deleteSandbox(id: string, signal?: AbortSignal): Promise<void> {
    await this.requestVoid({
      method: "DELETE",
      path: `/sandboxes/${encodeURIComponent(id)}`,
      timeoutMs: TIMEOUT_DELETE_MS,
      signal,
    });
  }

  async createSignedPreviewUrl(
    id: string,
    port: number,
    expirySeconds: number,
    signal?: AbortSignal
  ): Promise<DaytonaSignedPreviewUrlResponse> {
    return this.requestJson(daytonaSignedPreviewUrlResponseSchema, {
      method: "POST",
      path: `/sandboxes/${encodeURIComponent(id)}/ports/${port}/signed-preview-urls`,
      timeoutMs: TIMEOUT_PREVIEW_URL_MS,
      body: { expires_in_seconds: expirySeconds },
      signal,
    });
  }

  // -----------------------------------------------------------------------
  // Images
  // -----------------------------------------------------------------------

  /**
   * Request a capture of a running sandbox's disk as an image. Acceptance
   * means the capture was requested; only an image lookup can say whether it
   * completed.
   */
  async captureImage(sandboxId: string, name: string, signal?: AbortSignal): Promise<void> {
    await this.requestVoid({
      method: "POST",
      path: `/sandboxes/${encodeURIComponent(sandboxId)}/images`,
      timeoutMs: TIMEOUT_IMAGE_MS,
      body: { name },
      signal,
    });
  }

  /** Look an image up by its immutable id or by name. 404 throws. */
  async getImage(idOrName: string, signal?: AbortSignal): Promise<DaytonaImageResponse> {
    return this.requestJson(daytonaImageResponseSchema, {
      method: "GET",
      path: `/images/${encodeURIComponent(idOrName)}`,
      timeoutMs: TIMEOUT_IMAGE_MS,
      signal,
    });
  }

  /** Every image that matches `filter`. Results can trail the images by a few seconds. */
  async searchImages(
    filter: DaytonaImageFilter,
    signal?: AbortSignal
  ): Promise<DaytonaImageResponse[]> {
    const images: DaytonaImageResponse[] = [];
    const query = new URLSearchParams({ ...filter, limit: String(IMAGE_PAGE_SIZE) });
    for (;;) {
      const page = await this.requestJson(daytonaImagePageSchema, {
        method: "GET",
        path: `/images/search?${query}`,
        timeoutMs: TIMEOUT_IMAGE_MS,
        signal,
      });
      images.push(...page.images);
      if (!page.next_cursor) return images;
      if (page.next_cursor === query.get("cursor")) {
        throw new DaytonaApiError("Invalid Daytona pagination response", 200);
      }
      query.set("cursor", page.next_cursor);
    }
  }

  /** Refused with 409 while a sandbox created from the image still exists, even a stopped one. */
  async deleteImage(idOrName: string, signal?: AbortSignal): Promise<void> {
    await this.requestVoid({
      method: "DELETE",
      path: `/images/${encodeURIComponent(idOrName)}`,
      timeoutMs: TIMEOUT_IMAGE_MS,
      signal,
    });
  }

  // -----------------------------------------------------------------------
  // Toolbox (per-sandbox proxy)
  // -----------------------------------------------------------------------

  /** Start a shell command that reads its stdin from `writeProcessInput`. */
  async startProcess(
    target: DaytonaToolboxTarget,
    command: string,
    signal?: AbortSignal
  ): Promise<DaytonaProcess> {
    return this.requestJson(daytonaProcessSchema, {
      method: "POST",
      path: `${this.toolboxPath(target)}/processes`,
      timeoutMs: TIMEOUT_TOOLBOX_MS,
      body: { kind: "exec", shellCommand: command, stdin: "open" },
      baseUrl: target.baseUrl,
      redact: dropText,
      signal,
    });
  }

  /** Write all of a process's stdin and close it. The one secret-bearing toolbox request. */
  async writeProcessInput(
    target: DaytonaToolboxTarget,
    processId: string,
    input: string,
    signal?: AbortSignal
  ): Promise<void> {
    await this.requestVoid({
      method: "POST",
      path: `${this.toolboxPath(target)}/processes/${encodeURIComponent(processId)}/stdin`,
      timeoutMs: TIMEOUT_TOOLBOX_MS,
      body: { data: input, eof: true },
      baseUrl: target.baseUrl,
      redact: dropText,
      signal,
    });
  }

  /** A process's exit, or an answer without an exit code when it still runs after `waitMs`. */
  async waitForProcess(
    target: DaytonaToolboxTarget,
    processId: string,
    waitMs: number,
    signal?: AbortSignal
  ): Promise<DaytonaProcessExit> {
    return this.requestJson(daytonaProcessExitSchema, {
      method: "GET",
      path: `${this.toolboxPath(target)}/processes/${encodeURIComponent(processId)}/wait?timeoutMs=${waitMs}`,
      timeoutMs: waitMs + TIMEOUT_TOOLBOX_MS,
      baseUrl: target.baseUrl,
      redact: dropText,
      signal,
    });
  }

  // -----------------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------------

  /** Toolbox routes are prefixed with the sandbox they address. */
  private toolboxPath(target: DaytonaToolboxTarget): string {
    return `/${encodeURIComponent(target.sandboxId)}`;
  }

  private getHeaders(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      Authorization: `Bearer ${this.config.apiKey}`,
    };
  }

  /**
   * Request whose success body is required: it must be JSON and must satisfy
   * `schema`, otherwise the call fails as an invalid response. The value type
   * comes from the schema, so validating the body is the only way to produce
   * one — a caller cannot opt out of it.
   */
  private requestJson<T>(schema: z.ZodType<T>, request: DaytonaRequest): Promise<T> {
    return this.send(request, async (response) => {
      const parsed = schema.safeParse(parseJson(await response.text()));
      if (!parsed.success) {
        throw new DaytonaApiError("Invalid Daytona API response", response.status);
      }
      return parsed.data;
    });
  }

  /** Command whose success body, if it has one, carries nothing we act on. */
  private requestVoid(request: DaytonaRequest): Promise<void> {
    return this.send<void>(request, () => {});
  }

  /**
   * Issue the request under its own timeout, composed with the caller's
   * signal so a whole flow can be cancelled, and hand a successful response
   * to `consume`. The timeout stays armed while `consume` reads the body, and
   * surfaces as RequestDeadlineError; the caller's own abort surfaces as
   * DaytonaCancelledError.
   */
  private async send<T>(
    request: DaytonaRequest,
    consume: (response: Response) => T | Promise<T>
  ): Promise<T> {
    const url = `${request.baseUrl ?? this.baseUrl}${request.path}`;
    const endpoint = `${request.method} ${request.path}`;
    try {
      return await withRequestDeadline(
        "daytona",
        endpoint,
        request.timeoutMs,
        request.signal,
        async (signal) => {
          const init: RequestInit = { method: request.method, headers: this.getHeaders(), signal };
          if (request.body !== undefined) {
            init.body = JSON.stringify(request.body);
          }
          const response = await fetch(url, init);
          if (!response.ok) {
            throw this.toApiError(endpoint, response.status, await response.text(), request.redact);
          }
          return await consume(response);
        }
      );
    } catch (error) {
      if (
        request.signal?.aborted &&
        !(error instanceof DaytonaApiError) &&
        !(error instanceof DaytonaNotFoundError) &&
        !(error instanceof RequestDeadlineError)
      ) {
        throw new DaytonaCancelledError();
      }
      throw error;
    }
  }

  /**
   * An error message an operator can act on and a log can hold: the endpoint,
   * the status, Daytona's error code, and a truncated, redacted excerpt of its
   * explanation.
   */
  private toApiError(
    endpoint: string,
    status: number,
    text: string,
    redact: (text: string) => string = (value) => value
  ): DaytonaNotFoundError | DaytonaApiError {
    const body = daytonaErrorBodySchema.safeParse(parseJson(text)).data;
    const explanation = redact(body?.message ?? text)
      .split(this.config.apiKey)
      .join("[redacted]")
      .trim();
    const excerpt =
      explanation.length > MAX_ERROR_BODY_CHARS
        ? `${explanation.slice(0, MAX_ERROR_BODY_CHARS)}...`
        : explanation;
    const message = [`Daytona API error ${status} on ${endpoint}`, body?.code, excerpt]
      .filter(Boolean)
      .join(": ");
    return status === 404
      ? new DaytonaNotFoundError(message, body?.code)
      : new DaytonaApiError(message, status, body?.code);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Toolbox errors can echo the command or its stdin; their code and status are enough. */
const dropText = () => "";

function trimTrailingSlashes(url: string): string {
  return url.replace(/\/+$/, "");
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * The toolbox endpoint a sandbox reports.
 *
 * Every toolbox request carries the API key in its Authorization header, so a
 * base URL that is not HTTPS is refused before the first one is issued. The
 * refusal names the scheme and nothing else: a proxy URL can itself carry a
 * signed token, and this message reaches logs.
 */
export function daytonaToolboxTarget(sandbox: DaytonaSandboxResponse): DaytonaToolboxTarget {
  let url: URL;
  try {
    url = new URL(sandbox.toolbox_proxy_url ?? "");
  } catch {
    throw new Error("Daytona did not report a valid toolbox URL for the sandbox");
  }
  if (url.protocol !== "https:") {
    throw new Error(`Daytona toolbox URL must use https, not ${url.protocol.slice(0, -1)}`);
  }
  return { sandboxId: sandbox.id, baseUrl: trimTrailingSlashes(url.href) };
}

/**
 * Pace one step of a polling flow, and end the flow the moment the caller's
 * budget is spent.
 *
 * Rejecting rather than resolving on abort is what keeps a cancelled poll
 * from spinning: a loop whose wait returns instantly, over a transport that
 * ignores the signal, would never yield to its own deadline again.
 */
export function delayUnlessCancelled(delayMs: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DaytonaCancelledError());
      return;
    }
    const timeoutId = setTimeout(resolve, delayMs);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timeoutId);
        reject(new DaytonaCancelledError());
      },
      { once: true }
    );
  });
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createDaytonaRestClient(config: DaytonaRestConfig): DaytonaRestClient {
  return new DaytonaRestClient(config);
}
