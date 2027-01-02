/**
 * Daytona sandbox provider — calls the Daytona v2 REST API directly.
 *
 * A session's sandbox is persistent: a stop keeps its disk, and a start boots
 * it again with the environment it was created with. Without free capacity
 * both a create and a start wait in Daytona's queue, so the two are followed
 * until the sandbox runs, and withdrawn when the session gives up on them.
 *
 * Prebuilt images: a spawn creates from the image the control plane selected
 * for it in place of the base one. A Daytona capture preserves the image's
 * environment, so the boot markers below are set explicitly on every create:
 * a value baked into an image can never decide how a session boots.
 */

import { bytesToHex } from "@open-inspect/shared/auth";
import { supportsConfigurableSandboxTimeout } from "@open-inspect/shared/types/integrations";
import { resolveSandboxPortPlan, type SandboxPortPlan } from "./port-resolution";
import { createLogger } from "../../logger";
import type { SourceControlProviderName } from "../../source-control";
import {
  classifyDaytonaError,
  createDaytonaSandbox,
  DAYTONA_START_BUDGET_MS,
  DAYTONA_START_TIMEOUT_SECONDS,
  daytonaResources,
  DaytonaSandboxGoneError,
  isGoneStatus,
  LIFECYCLE_POLL_INTERVAL_MS,
  startDaytonaSandbox,
  waitUntilDaytonaSandboxRuns,
  withdrawDaytonaSandbox,
} from "../daytona-lifecycle";
import type {
  DaytonaLifecyclePolicy,
  DaytonaRestClient,
  DaytonaSandboxResponse,
} from "../daytona-rest-client";
import {
  DaytonaApiError,
  DaytonaNotFoundError,
  delayUnlessCancelled,
  isDaytonaV0Id,
} from "../daytona-rest-client";
import {
  buildSandboxEnvVars,
  DEFERRED_START_ENV_VAR,
  deriveCodeServerPassword,
  deriveVncPassword,
  IMAGE_BUILD_MODE_ENV_VAR,
  scmCloneIdentity,
  type ScmCloneIdentity,
} from "../sandbox-env";
import {
  PrebuiltImageUnavailableError,
  SandboxSnapshotNotDeliveredError,
  signalUntilDeadline,
  type CreateSandboxConfig,
  type CreateSandboxResult,
  type ResumeConfig,
  type ResumeResult,
  type SandboxLifetime,
  type SandboxProvider,
  type SandboxProviderCapabilities,
  type StopConfig,
  type StopResult,
  type VncAccess,
} from "../provider";

const log = createLogger("daytona-provider");

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_PREVIEW_EXPIRY_SECONDS = 3900;

/** The longest one run of a sandbox may last on every Daytona plan. */
const MAX_RUN_SECONDS = 86_400;

/** Budget for a stop when the caller set no deadline of its own. */
const STOP_BUDGET_MS = 120_000;

/** Longest sandbox name Daytona accepts. */
const MAX_NAME_CHARS = 128;

/** What makes a logical sandbox id unique: the timestamp at its end. */
const NAME_SUFFIX_CHARS = 14;

/** Names Daytona sets itself and refuses in a create's environment. */
const RESERVED_ENV_PATTERN = /^(RLP_|DAYTONA_(?!(API_URL|OTEL_ENDPOINT|DOCKER_START)$))/;

/**
 * Why Daytona cannot start a sandbox from an image. The session then boots from
 * the base image, and the prebuilt one is built again in the region in use.
 */
const UNUSABLE_IMAGE_CODES: ReadonlySet<string | undefined> = new Set([
  "IMAGE_NOT_FOUND",
  "IMAGE_NOT_READY",
  "IMAGE_BUILD_FAILED",
  "REGION_UNAVAILABLE",
]);

// ---------------------------------------------------------------------------
// Provider config
// ---------------------------------------------------------------------------

export interface DaytonaProviderConfig {
  scmProvider: SourceControlProviderName;
  gitlabAccessToken?: string;
  /** Secret used for domain-separated sandbox access password derivation. */
  sandboxAccessPasswordSecret: string;
  /** Minutes before Daytona stops an idle session sandbox; 0 never. */
  autoStopIntervalMinutes: number;
}

// ---------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------

export class DaytonaSandboxProvider implements SandboxProvider {
  readonly name = "daytona";

  readonly capabilities: SandboxProviderCapabilities = {
    supportsSandboxTimeout: supportsConfigurableSandboxTimeout(this.name),
    supportsSnapshots: false,
    supportsRestore: false,
    supportsPersistentResume: true,
    supportsExplicitStop: true,
  };

  constructor(
    private readonly client: DaytonaRestClient,
    private readonly providerConfig: DaytonaProviderConfig
  ) {}

  // -----------------------------------------------------------------------
  // SandboxProvider interface
  // -----------------------------------------------------------------------

  async createSandbox(config: CreateSandboxConfig): Promise<CreateSandboxResult> {
    const requestedAtMs = Date.now();
    const deadlineAtMs = requestedAtMs + DAYTONA_START_BUDGET_MS;
    let created: DaytonaSandboxResponse | undefined;
    try {
      const portPlan = resolveSandboxPortPlan(
        {
          codeServer: config.codeServerEnabled === true,
          terminal: config.sandboxSettings?.terminalEnabled === true,
          vnc: config.vncEnabled === true,
        },
        config.sandboxSettings
      );

      created = await createDaytonaSandbox(this.client, deadlineAtMs, {
        name: sandboxName(config.sandboxId),
        // A prebuilt image id is a Daytona image; spawn from it in place of
        // the base image. Selection is the control plane's (image-selection.ts).
        image: config.prebuiltImageId || this.client.requireBaseSnapshot(),
        idempotency_key: await idempotencyKey(config),
        env: await this.buildEnvVars(config, portPlan),
        labels: this.buildLabels(config),
        ...daytonaResources(config.sandboxSettings),
        ...(this.client.config.target ? { region_id: this.client.config.target } : {}),
        persistent: true,
        lifecycle_policy: this.lifecyclePolicy(),
        create_timeout_seconds: DAYTONA_START_TIMEOUT_SECONDS,
      });
      if (created.status !== "running") {
        await waitUntilDaytonaSandboxRuns(this.client, created.id, deadlineAtMs);
      }

      // Preview URLs are user-facing extras, not how a session runs: resolve
      // each independently so one unavailable service cannot hide the live
      // sandbox or other access that succeeded.
      const access = await this.buildTunnelUrls(
        created.id,
        config.sandboxId,
        config.timeoutSeconds,
        portPlan
      );

      return {
        sandboxId: config.sandboxId,
        providerObjectId: created.id,
        createdAt: Date.now(),
        lifetime: newRunLifetime(requestedAtMs),
        ...access,
      };
    } catch (error) {
      // Left in the queue, the sandbox could start and cost money long after
      // the session has given up on it.
      if (created) await withdrawDaytonaSandbox(this.client, created.id, "delete");
      if (config.prebuiltImageId && isUnusableImageError(error)) {
        throw new PrebuiltImageUnavailableError(
          `Daytona prebuilt image is unavailable (${error.code})`,
          error
        );
      }
      throw classifyDaytonaError("Failed to create Daytona sandbox", error);
    }
  }

  async resumeSandbox(config: ResumeConfig): Promise<ResumeResult> {
    const requestedAtMs = Date.now();
    try {
      const portPlan = resolveSandboxPortPlan(
        {
          codeServer: config.codeServerEnabled === true,
          terminal: config.sandboxSettings?.terminalEnabled === true,
          vnc: config.vncEnabled === true,
        },
        config.sandboxSettings
      );
      const { sandbox, wasRunning } = await startDaytonaSandbox(
        this.client,
        config.providerObjectId
      );

      // Tunnel URL generation runs after start so a preview-URL failure
      // doesn't mask a successful resume.
      const access = await this.buildTunnelUrls(
        config.providerObjectId,
        config.sandboxId,
        config.timeoutSeconds,
        portPlan
      );

      return {
        success: true,
        providerObjectId: config.providerObjectId,
        lifetime: wasRunning ? reportedLifetime(sandbox) : newRunLifetime(requestedAtMs),
        ...access,
      };
    } catch (error) {
      if (error instanceof DaytonaNotFoundError || error instanceof DaytonaSandboxGoneError) {
        return {
          success: false,
          error: isDaytonaV0Id(config.providerObjectId)
            ? "The sandbox was created on Daytona v0 and cannot be resumed on v2. Its files are still on Daytona v0"
            : `Sandbox no longer exists in Daytona: ${error.message}`,
          shouldSpawnFresh: true,
        };
      }
      throw classifyDaytonaError("Failed to resume Daytona sandbox", error);
    }
  }

  async stopSandbox(config: StopConfig): Promise<StopResult> {
    const destroy = config.intent === "destroy";
    if (!destroy && isDaytonaV0Id(config.providerObjectId)) {
      // It can still be running: a sandbox from before the upgrade reconnects to the control plane.
      throw new SandboxSnapshotNotDeliveredError(
        "it was created on Daytona v0, which Open-Inspect no longer uses, and its files are still there"
      );
    }
    const signal = signalUntilDeadline(
      config.deadlineAtMs ?? Date.now() + STOP_BUDGET_MS,
      config.signal
    );
    try {
      if (!destroy) return await this.stopAndKeepDisk(config.providerObjectId, signal);
      await this.client.deleteSandbox(config.providerObjectId, signal);
      return { success: true };
    } catch (error) {
      if (error instanceof DaytonaNotFoundError) {
        return destroy
          ? { success: true }
          : {
              success: false,
              error: "Sandbox disappeared before graceful shutdown was verified",
            };
      }
      throw classifyDaytonaError(`Failed to ${destroy ? "delete" : "stop"} Daytona sandbox`, error);
    }
  }

  /** Stop a sandbox, and confirm it only once its disk is saved. */
  private async stopAndKeepDisk(id: string, signal?: AbortSignal): Promise<StopResult> {
    try {
      await this.client.stopSandbox(id, signal);
    } catch (error) {
      // Nothing is left to stop; the read below says what became of the sandbox.
      if (!(error instanceof DaytonaApiError && error.status === 409)) throw error;
    }
    for (;;) {
      const sandbox = await this.client.getSandboxWhenStopped(id, signal);
      if (sandbox.status === "stopped") return { success: true };
      if (isGoneStatus(sandbox.status)) {
        return { success: false, error: `Sandbox state was ${sandbox.status} after stop` };
      }
      await delayUnlessCancelled(LIFECYCLE_POLL_INTERVAL_MS, signal);
    }
  }

  private lifecyclePolicy(): DaytonaLifecyclePolicy {
    const idleSeconds = Math.round(this.providerConfig.autoStopIntervalMinutes * 60);
    return {
      timeout_seconds: MAX_RUN_SECONDS,
      on_timeout: "stop",
      ...(idleSeconds > 0
        ? { idle_expiry_seconds: idleSeconds, on_idle_timeout: "stop" }
        : { idle_expiry_seconds: -1 }),
      // Only the control plane starts a session's sandbox, never an open preview tab.
      wake_on_request: false,
    };
  }

  // -----------------------------------------------------------------------
  // Env var assembly
  // -----------------------------------------------------------------------

  private async buildEnvVars(
    config: CreateSandboxConfig,
    portPlan: SandboxPortPlan
  ): Promise<Record<string, string>> {
    const envVars = buildSandboxEnvVars(config, {
      scmIdentity: this.cloneIdentity(),
      portPlan,
      emitDisabledTerminalEnv: true,
      codeServerPassword: config.codeServerEnabled
        ? await deriveCodeServerPassword(
            config.sandboxId,
            this.providerConfig.sandboxAccessPasswordSecret
          )
        : undefined,
      vncPassword: config.vncEnabled
        ? await deriveVncPassword(config.sandboxId, this.providerConfig.sandboxAccessPasswordSecret)
        : undefined,
    });

    // Every boot marker is stated, never merely omitted: a capture preserves
    // the image's environment, so an absent key would leave a value the image
    // was built with in force. The runtime reads each as
    // `=== "true"`, so "false" is an explicit no.
    //
    // The callback-contract keys (OI_REPO_IMAGE_*) are deliberately NOT set,
    // not even to "": the runtime treats the PRESENCE of any of them as a
    // build-callback context and aborts the boot on a partial one.
    Object.assign(envVars, {
      [DEFERRED_START_ENV_VAR]: "false",
      [IMAGE_BUILD_MODE_ENV_VAR]: "false",
      RESTORED_FROM_SNAPSHOT: "false",
      FROM_REPO_IMAGE: config.prebuiltImageId ? "true" : "false",
    });
    if (config.prebuiltImageId) {
      envVars.REPO_IMAGE_SHA = config.prebuiltImageSha ?? "";
    }

    // Daytona refuses the whole create over one of its own names, so a secret
    // under one of them can never be delivered.
    const reserved = Object.keys(envVars).filter((name) => RESERVED_ENV_PATTERN.test(name));
    for (const name of reserved) delete envVars[name];
    if (reserved.length > 0) {
      log.warn("daytona.reserved_env_dropped", { sandbox_id: config.sandboxId, names: reserved });
    }
    return envVars;
  }

  private cloneIdentity(): ScmCloneIdentity {
    return scmCloneIdentity(this.providerConfig.scmProvider);
  }

  // -----------------------------------------------------------------------
  // Label assembly
  // -----------------------------------------------------------------------

  private buildLabels(config: CreateSandboxConfig): Record<string, string> {
    return {
      openinspect_framework: "open-inspect",
      openinspect_session_id: config.sessionId,
      openinspect_expected_sandbox_id: config.sandboxId,
      ...(config.repoOwner && config.repoName
        ? { openinspect_repo: `${config.repoOwner}/${config.repoName}` }
        : {}),
    };
  }

  // -----------------------------------------------------------------------
  // Tunnel URL generation
  // -----------------------------------------------------------------------

  private async buildTunnelUrls(
    daytonaSandboxId: string,
    logicalSandboxId: string,
    timeoutSeconds: number | undefined,
    portPlan: SandboxPortPlan
  ): Promise<{
    codeServerUrl?: string;
    codeServerPassword?: string;
    ttydUrl?: string;
    vncAccess?: VncAccess;
    tunnelUrls?: Record<string, string>;
  }> {
    const expirySeconds = resolvePreviewExpirySeconds(timeoutSeconds);
    const requests: Array<{
      kind: "codeServer" | "terminal" | "vnc" | "tunnel";
      port: number;
    }> = [];
    if (portPlan.codeServerPort !== undefined) {
      requests.push({ kind: "codeServer", port: portPlan.codeServerPort });
    }
    if (portPlan.terminalPort !== undefined) {
      requests.push({ kind: "terminal", port: portPlan.terminalPort });
    }
    if (portPlan.vncPort !== undefined) {
      requests.push({ kind: "vnc", port: portPlan.vncPort });
    }
    for (const port of portPlan.extraTunnelPorts) {
      requests.push({ kind: "tunnel", port });
    }
    const previews = await Promise.allSettled(
      requests.map(async (request) => {
        const preview = await this.client.createSignedPreviewUrl(
          daytonaSandboxId,
          request.port,
          expirySeconds
        );
        let password: string | undefined;
        if (request.kind === "codeServer") {
          password = await deriveCodeServerPassword(
            logicalSandboxId,
            this.providerConfig.sandboxAccessPasswordSecret
          );
        } else if (request.kind === "vnc") {
          password = await deriveVncPassword(
            logicalSandboxId,
            this.providerConfig.sandboxAccessPasswordSecret
          );
        }
        return { request, url: preview.url, password };
      })
    );

    let codeServerUrl: string | undefined;
    let codeServerPassword: string | undefined;
    let ttydUrl: string | undefined;
    let vncAccess: VncAccess | undefined;
    const tunnelUrls: Record<string, string> = {};
    for (const [index, preview] of previews.entries()) {
      if (preview.status === "rejected") {
        const request = requests[index];
        log.warn("daytona.preview_url_failed", {
          sandbox_id: logicalSandboxId,
          access_kind: request.kind,
          port: request.port,
          error: preview.reason instanceof Error ? preview.reason.message : String(preview.reason),
        });
        continue;
      }
      const { request, url, password } = preview.value;
      if (request.kind === "codeServer") {
        codeServerUrl = url;
        codeServerPassword = password;
      } else if (request.kind === "terminal") {
        ttydUrl = url;
      } else if (request.kind === "vnc" && password) {
        vncAccess = { url, password };
      } else if (request.kind === "tunnel") {
        tunnelUrls[String(request.port)] = url;
      }
    }

    return {
      codeServerUrl,
      codeServerPassword,
      ttydUrl,
      vncAccess,
      tunnelUrls: Object.keys(tunnelUrls).length > 0 ? tunnelUrls : undefined,
    };
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function resolvePreviewExpirySeconds(timeoutSeconds: number | undefined): number {
  if (!timeoutSeconds) return DEFAULT_PREVIEW_EXPIRY_SECONDS;
  return Math.min(86400, Math.max(900, timeoutSeconds + 300));
}

/**
 * The logical sandbox id inside Daytona's name limits. A repository path can
 * carry a slash (a GitLab subgroup) and can be longer than a name may be.
 */
function sandboxName(sandboxId: string): string {
  const name = sandboxId.replace(/[^A-Za-z0-9._-]/g, "-");
  return name.length <= MAX_NAME_CHARS
    ? name
    : name.slice(0, MAX_NAME_CHARS - NAME_SUFFIX_CHARS) + name.slice(-NAME_SUFFIX_CHARS);
}

/**
 * One key per spawn attempt. The session is part of it because a logical
 * sandbox id, a repository plus a timestamp, is not unique on its own.
 */
async function idempotencyKey(config: CreateSandboxConfig): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${config.sessionId}:${config.sandboxId}`)
  );
  return `openinspect-${bytesToHex(new Uint8Array(digest))}`;
}

/**
 * The lifetime of a run this provider has just asked for. It counts from the
 * request, because the deadline Daytona reports can still be the previous
 * run's for a moment after a start.
 */
function newRunLifetime(requestedAtMs: number): SandboxLifetime {
  return {
    kind: "finite",
    expiresAtMs: requestedAtMs + MAX_RUN_SECONDS * 1000,
    observedAtMs: Date.now(),
    source: "conservative_start_bound",
  };
}

/** The lifetime of a run that began earlier. */
function reportedLifetime(sandbox: DaytonaSandboxResponse): SandboxLifetime {
  const observedAtMs = Date.now();
  const expiresAtMs = Date.parse(sandbox.lifecycle_policy?.timeout_at ?? "");
  return Number.isFinite(expiresAtMs)
    ? { kind: "finite", expiresAtMs, observedAtMs, source: "provider" }
    : { kind: "unknown", observedAtMs, reason: "Daytona sandbox omitted a valid timeout_at" };
}

/**
 * Whether Daytona refused a create because of its image. Only such an answer
 * may retire a prebuilt image: a full or unreachable Daytona says nothing
 * about it.
 */
function isUnusableImageError(error: unknown): error is DaytonaApiError | DaytonaNotFoundError {
  return (
    (error instanceof DaytonaApiError || error instanceof DaytonaNotFoundError) &&
    UNUSABLE_IMAGE_CODES.has(error.code)
  );
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createDaytonaProvider(
  client: DaytonaRestClient,
  providerConfig: DaytonaProviderConfig
): DaytonaSandboxProvider {
  return new DaytonaSandboxProvider(client, providerConfig);
}
