/**
 * The Daytona resources one environment image build owns: the temporary
 * source sandbox its setup hook runs in, and the image captured from it.
 *
 * Nothing the build needs may ride the source's create request, because the
 * build must not run before its sandbox id is bound, and its secrets must not
 * reach the image. The source is created dormant instead, its id is bound,
 * and only then is the build launched over the toolbox's stdin channel.
 *
 * Every read a destructive call depends on verifies ownership from the build's
 * labels first: a resource recovered by a search is only ever acted on when
 * its labels name this framework and this build.
 */

import type { SandboxResources } from "@open-inspect/shared/types/integrations";
import { createLogger } from "../logger";
import type { SourceControlProviderName } from "../source-control";
import {
  classifyDaytonaError,
  createDaytonaSandbox,
  DAYTONA_START_BUDGET_MS,
  DAYTONA_START_TIMEOUT_SECONDS,
  daytonaResources,
  isDaytonaUnavailable,
  isLostDaytonaResponse,
  LIFECYCLE_POLL_INTERVAL_MS,
  waitUntilDaytonaSandboxRuns,
} from "../sandbox/daytona-lifecycle";
import type {
  DaytonaImageResponse,
  DaytonaRestClient,
  DaytonaSandboxResponse,
} from "../sandbox/daytona-rest-client";
import {
  DaytonaApiError,
  DaytonaNotFoundError,
  daytonaBuildResourceName,
  daytonaToolboxTarget,
  delayUnlessCancelled,
  isDaytonaV0Id,
} from "../sandbox/daytona-rest-client";
import {
  DEFERRED_START_ENV_VAR,
  IMAGE_BUILD_CONTEXT_START_ARGUMENT,
  imageBuildSandboxIdentity,
  scmCloneIdentity,
  type ScmCloneIdentity,
} from "../sandbox/sandbox-env";
import { SandboxProviderError, type ImageBuildProviderTriggerConfig } from "../sandbox/provider";

const log = createLogger("image-builds:daytona");

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/**
 * The launch command. Static and secret-free by construction: everything the
 * build needs arrives on the command's stdin. Its output goes to `/run`, which
 * is in memory: Daytona keeps the output of a process on the sandbox's disk
 * otherwise, and a capture would copy a setup hook's output into the image.
 */
const IMAGE_BUILD_LAUNCH_COMMAND = `exec python -m sandbox_runtime.entrypoint ${IMAGE_BUILD_CONTEXT_START_ARGUMENT} > /run/oi-image-build.log 2>&1`;

/** Wire version of the launch context (sandbox_runtime/image_build_context_start.py). */
const IMAGE_BUILD_CONTEXT_VERSION = 1;

/** Long enough for the launcher to reject an unusable context and exit. */
const BUILD_LAUNCH_SETTLE_MS = 3_000;
/** How long a capture is asked for before its request counts as failed or lost. */
const CAPTURE_REQUEST_TIMEOUT_MS = 60_000;
/** Deletion is asynchronous; this is how long one cleanup attempt watches it. */
const CLEANUP_POLL_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface DaytonaImageBuildResourcesConfig {
  scmProvider: SourceControlProviderName;
}

/** A build trigger with the scope's resource request, which sizes the build sandbox. */
export interface DaytonaImageBuildTriggerConfig extends ImageBuildProviderTriggerConfig {
  resources?: SandboxResources;
}

// ---------------------------------------------------------------------------
// Resources
// ---------------------------------------------------------------------------

export class DaytonaImageBuildResources {
  constructor(
    private readonly client: DaytonaRestClient,
    private readonly providerConfig: DaytonaImageBuildResourcesConfig
  ) {}

  /**
   * Start a Daytona image build.
   *
   * The source is created dormant (`OI_DEFERRED_START`), which makes the
   * create safe to issue before anything is bound; its id is bound; and only
   * then is the build launched, with the whole build context in one line on
   * the launcher's stdin.
   *
   * Ordering is the contract: nothing repository-shaped runs before the bind,
   * so a build that reports completion is always a build whose row names the
   * sandbox that reported it.
   */
  async triggerImageBuild(config: DaytonaImageBuildTriggerConfig): Promise<void> {
    const identity = imageBuildSandboxIdentity(config, Date.now());
    const sourceName = await daytonaBuildResourceName("source", config.buildId);
    const deadlineAtMs = Date.now() + DAYTONA_START_BUDGET_MS;

    try {
      const created = await createDaytonaSandbox(this.client, deadlineAtMs, {
        name: sourceName,
        image: this.client.requireBaseSnapshot(),
        idempotency_key: sourceName,
        // Neither value is secret, and the launcher clears the dormant marker
        // before the build composes.
        env: { [DEFERRED_START_ENV_VAR]: "true", PYTHONUNBUFFERED: "1" },
        labels: identity.labels,
        ...daytonaResources(config.resources),
        ...(this.client.config.target ? { region_id: this.client.config.target } : {}),
        // Captured while it runs and never started again. A long quiet setup
        // hook must not look idle, so its lifetime is all that ends it.
        persistent: false,
        lifecycle_policy: {
          timeout_seconds: config.providerSessionTimeoutSeconds,
          on_timeout: "delete",
          idle_expiry_seconds: -1,
          wake_on_request: false,
        },
        create_timeout_seconds: DAYTONA_START_TIMEOUT_SECONDS,
      });
      // Reject a hostile or empty id BEFORE binding it: the id is persisted
      // as the build's provider session and addressed in toolbox paths.
      assertSafeProviderSessionId(created.id);
      await config.onProviderSessionCreated(created.id);

      const running =
        created.status === "running"
          ? created
          : await waitUntilDaytonaSandboxRuns(this.client, created.id, deadlineAtMs);
      const target = daytonaToolboxTarget(running);
      const launcher = await this.client.startProcess(target, IMAGE_BUILD_LAUNCH_COMMAND);
      await this.client.writeProcessInput(
        target,
        launcher.id,
        buildLaunchContextLine(config, created.id, identity.sandboxId, this.cloneIdentity())
      );

      // The launcher rejects an unusable context before it composes anything,
      // and exits. Watch it for a moment: a build that already refused its own
      // launch must fail the trigger rather than be waited on until the
      // callback times out.
      const { exitCode } = await this.client.waitForProcess(
        target,
        launcher.id,
        BUILD_LAUNCH_SETTLE_MS
      );
      if (typeof exitCode === "number" && exitCode !== 0) {
        throw new SandboxProviderError(
          `Daytona image-build launcher exited ${exitCode}`,
          "permanent"
        );
      }

      log.info("daytona.image_build_triggered", {
        build_id: config.buildId,
        scope_kind: config.scopeKind,
        scope_id: config.scopeId,
        sandbox_id: created.id,
        request_id: config.correlation.request_id,
        trace_id: config.correlation.trace_id,
      });
    } catch (error) {
      // The workflow must arbitrate trigger failure against callback acceptance
      // before deleting the source. A fast build may already be finalizing when
      // this probe fails, or when a delivered stdin request loses its response.
      // Unbound creates remain recoverable through the durable create intent.
      throw classifyDaytonaError("Failed to trigger Daytona image build", error);
    }
  }

  /**
   * Ask Daytona to capture a running source's disk as `imageName`.
   *
   * Acceptance is not an artifact: only an image lookup can say whether the
   * capture completed. Image names are unique and only this build ever asks
   * for this one, so a lost request is safe to repeat, and a name that is
   * taken says that an earlier one got through.
   */
  async captureBuildImage(
    providerSessionId: string,
    imageName: string,
    signal?: AbortSignal
  ): Promise<void> {
    const deadline = Date.now() + CAPTURE_REQUEST_TIMEOUT_MS;
    let lost: unknown;
    for (;;) {
      try {
        await this.client.captureImage(providerSessionId, imageName, signal);
        return;
      } catch (error) {
        const code = error instanceof DaytonaApiError ? error.code : undefined;
        if (code === "IMAGE_NAME_TAKEN") return;
        if (isLostDaytonaResponse(error)) lost ??= error;
        const repeatable =
          isDaytonaUnavailable(error) ||
          code === "DISK_NOT_READY" ||
          code === "SANDBOX_TRANSITION_IN_PROGRESS";
        // A refusal says nothing about an earlier request whose answer got lost.
        if (!repeatable || Date.now() >= deadline) throw lost ?? error;
      }
      await delayUnlessCancelled(LIFECYCLE_POLL_INTERVAL_MS, signal);
    }
  }

  /**
   * The image a build captured as `imageName`, or null when there is none.
   * Naming the source too is what proves that the image is this build's.
   */
  async findBuildImage(
    imageName: string,
    providerSessionId: string,
    signal?: AbortSignal
  ): Promise<DaytonaImageResponse | null> {
    // Nothing was ever captured on v2 from a build that ran on Daytona v0.
    if (isDaytonaV0Id(providerSessionId)) return null;
    const [image] = await this.client.searchImages(
      { name: imageName, sandbox_id: providerSessionId },
      signal
    );
    return image ?? null;
  }

  /** The image under `nameOrId`, or null when the provider has none. */
  async getImage(nameOrId: string, signal?: AbortSignal): Promise<DaytonaImageResponse | null> {
    try {
      return await this.client.getImage(nameOrId, signal);
    } catch (error) {
      if (error instanceof DaytonaNotFoundError) return null;
      throw error;
    }
  }

  /**
   * Read a build's bound source sandbox, refusing one whose labels say it
   * belongs to another build. Null when the provider no longer has it.
   */
  async getBuildSandbox(
    providerSessionId: string,
    expectedBuildId: string,
    signal?: AbortSignal
  ): Promise<DaytonaSandboxResponse | null> {
    let sandbox: DaytonaSandboxResponse;
    try {
      sandbox = await this.client.getSandbox(providerSessionId, signal);
    } catch (error) {
      if (error instanceof DaytonaNotFoundError) return null;
      throw error;
    }
    // A deleted sandbox stays readable for a while.
    if (sandbox.status === "deleted") return null;
    if (!ownsBuildSource(sandbox, expectedBuildId)) {
      throw new SandboxProviderError(
        "Daytona sandbox does not carry this build's ownership labels",
        "permanent"
      );
    }
    return sandbox;
  }

  /**
   * Find a build's source sandbox by its ownership labels, for a create whose
   * response never arrived. The index can still list a sandbox that is gone,
   * so a match is read again before the caller is told anything.
   */
  async findBuildSandbox(
    buildId: string,
    signal?: AbortSignal
  ): Promise<DaytonaSandboxResponse | null> {
    const [match] = await this.client.findSandboxesByLabels(ownershipLabels(buildId), signal);
    return match ? await this.getBuildSandbox(match.id, buildId, signal) : null;
  }

  /**
   * Delete the exact temporary source of one build.
   *
   * Ownership is verified against the build labels before anything
   * destructive happens, and deletion is observed to completion: Daytona's
   * delete is asynchronous, so HTTP acceptance is not reclamation. A source
   * still being deleted when the budget runs out leaves the obligation pending
   * rather than reporting a teardown that has not happened.
   */
  async deleteBuildSandbox(
    providerSessionId: string,
    expectedBuildId: string,
    signal?: AbortSignal
  ): Promise<void> {
    if (!(await this.getBuildSandbox(providerSessionId, expectedBuildId, signal))) return;
    try {
      await this.client.deleteSandbox(providerSessionId, signal);
    } catch (error) {
      if (error instanceof DaytonaNotFoundError) return;
      throw error;
    }

    const deadline = Date.now() + CLEANUP_POLL_TIMEOUT_MS;
    while (!(await this.isDeleted(providerSessionId, signal))) {
      if (Date.now() >= deadline) {
        throw new SandboxProviderError("Daytona build sandbox is still being deleted", "transient");
      }
      await delayUnlessCancelled(LIFECYCLE_POLL_INTERVAL_MS, signal);
    }
  }

  /**
   * Delete one captured image by its immutable id.
   *
   * Refuses the configured base image outright: an artifact reference that
   * somehow names the base image would otherwise take the deployment's
   * ability to start any sandbox with it.
   */
  async deleteProviderImage(providerImageId: string, signal?: AbortSignal): Promise<void> {
    const image = await this.getImage(providerImageId, signal);
    if (!image) return;
    const baseSnapshot = this.client.config.baseSnapshot;
    if (baseSnapshot && (image.id === baseSnapshot || image.name === baseSnapshot)) {
      throw new SandboxProviderError(
        "Refusing to delete the configured Daytona base image",
        "permanent"
      );
    }
    try {
      await this.client.deleteImage(image.id, signal);
    } catch (error) {
      if (error instanceof DaytonaNotFoundError) return;
      if (error instanceof DaytonaApiError && error.status === 409) {
        // Daytona keeps an image for as long as a sandbox created from it
        // exists, even a stopped one, so the image waits for its sessions.
        throw new SandboxProviderError(
          "Daytona image is still used by a sandbox",
          "transient",
          error
        );
      }
      throw error;
    }
  }

  private async isDeleted(providerSessionId: string, signal?: AbortSignal): Promise<boolean> {
    try {
      return (await this.client.getSandbox(providerSessionId, signal)).status === "deleted";
    } catch (error) {
      if (error instanceof DaytonaNotFoundError) return true;
      throw error;
    }
  }

  private cloneIdentity(): ScmCloneIdentity {
    return scmCloneIdentity(this.providerConfig.scmProvider);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * The Daytona-issued id is persisted as the build's provider session and
 * addressed in toolbox paths — reject anything empty or outside the charset
 * before either use.
 */
function assertSafeProviderSessionId(providerSessionId: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(providerSessionId)) {
    throw new SandboxProviderError("Unsafe Daytona sandbox id for an image build", "permanent");
  }
}

/** The labels that say this framework and this build id created a sandbox. */
function ownershipLabels(buildId: string): Record<string, string> {
  return {
    openinspect_framework: "open-inspect",
    openinspect_kind: "environment-image-build",
    openinspect_build_id: buildId,
  };
}

function ownsBuildSource(sandbox: DaytonaSandboxResponse, buildId: string): boolean {
  return Object.entries(ownershipLabels(buildId)).every(
    ([name, value]) => sandbox.labels?.[name] === value
  );
}

/**
 * The one line written to the build launcher's stdin: everything the build
 * needs, and nothing the provider's container configuration will ever see.
 */
function buildLaunchContextLine(
  config: ImageBuildProviderTriggerConfig,
  providerSessionId: string,
  sandboxId: string,
  scmIdentity: ScmCloneIdentity
): string {
  const context = {
    version: IMAGE_BUILD_CONTEXT_VERSION,
    build_id: config.buildId,
    provider_session_id: providerSessionId,
    sandbox_id: sandboxId,
    callback_url: config.callbackUrl,
    failure_callback_url: config.failureCallbackUrl,
    callback_token: config.callbackToken,
    execution_timeout_seconds: config.buildExecutionTimeoutSeconds,
    repositories: config.repositories.map((repository) => ({
      repo_owner: repository.repoOwner,
      repo_name: repository.repoName,
      branch: repository.baseBranch,
    })),
    // Host and username travel even when no token could be brokered, so the
    // credential helper still targets the configured SCM.
    clone: {
      host: scmIdentity.host,
      username: scmIdentity.cloneUsername,
      ...(config.cloneToken ? { token: config.cloneToken } : {}),
    },
    env: config.userEnvVars ?? {},
  };
  return `${JSON.stringify(context)}\n`;
}
