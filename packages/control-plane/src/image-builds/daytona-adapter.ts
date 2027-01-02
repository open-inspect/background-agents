import type { DaytonaImageBuildResources } from "./daytona-build-resources";
import { isDaytonaUnavailable, isLostDaytonaResponse } from "../sandbox/daytona-lifecycle";
import {
  daytonaBuildResourceName,
  delayUnlessCancelled,
  type DaytonaImageResponse,
  type DaytonaSandboxResponse,
} from "../sandbox/daytona-rest-client";
import type { ImageBuildProviderImageRef } from "./model";
import type {
  CompletedImageBuildInput,
  DeleteImageInput,
  FailedImageBuildInput,
  FinalizeImageBuildInput,
  ImageBuildAdapter,
  ImageBuildPlan,
  ImageBuildProviderOperation,
  ImageBuildStartCallbacks,
  ReconcileOrphanOperationInput,
  ReconcileOrphanOperationOutcome,
  RecoverUnboundSourceInput,
} from "./types";
import {
  IMAGE_BUILD_FINALIZATION_GRACE_MS,
  resolveImageBuildProviderSessionTimeoutSeconds,
} from "./timeouts";
import { ImageBuildFinalizationAttemptError } from "./finalization-error";

const MS_PER_SECOND = 1000;

/**
 * Headroom between a capture's deadline and the expiry of the source it
 * reads, so the operation is abandoned while there is still time to clean up
 * rather than at the moment the source disappears.
 */
const CAPTURE_DEADLINE_HEADROOM_MS = 60_000;

/** How long one finalization attempt watches the capture it submitted. */
const CAPTURE_OBSERVATION_MS = 90_000;

const CAPTURE_POLL_INTERVAL_MS = 3_000;

/**
 * Daytona adapter for provider-session image builds.
 *
 * Daytona captures the source while it runs, and the operation outlives the
 * call that starts it: acceptance proves nothing, and only an image lookup
 * can say whether the capture produced anything.
 *
 * Finalization is therefore resumable rather than single-shot. Each delivery
 * does the next step it can prove is safe: reserve the image's unique name
 * under the build's lease; submit the capture; then reconcile that name until
 * the image is complete, failed, or past the operation's fixed deadline. A
 * delivery that finds a reservation already recorded ONLY reconciles it.
 *
 * Every lookup names the bound source sandbox as well as the reserved name,
 * so an image is only adopted or deleted when it was captured from this
 * build's source.
 */
export class DaytonaImageBuildAdapter implements ImageBuildAdapter {
  constructor(private readonly resources: DaytonaImageBuildResources) {}

  async startBuild(plan: ImageBuildPlan, callbacks: ImageBuildStartCallbacks): Promise<void> {
    await this.resources.triggerImageBuild({
      scopeKind: plan.scope.kind,
      scopeId: plan.scope.id,
      repositories: plan.repositories,
      buildId: plan.buildId,
      callbackUrl: plan.callbackUrl,
      failureCallbackUrl: plan.failureCallbackUrl,
      callbackToken: plan.callbackToken,
      userEnvVars: plan.userEnvVars,
      cloneToken: plan.cloneAuth.type === "credential_helper" ? plan.cloneAuth.token : undefined,
      // The scope's resource request sizes the build sandbox as it sizes the
      // session's: setup must not run out of memory on a smaller one.
      resources: plan.resources,
      buildExecutionTimeoutSeconds: Math.ceil(plan.buildTimeoutMs / MS_PER_SECOND),
      providerSessionTimeoutSeconds: resolveImageBuildProviderSessionTimeoutSeconds(
        plan.buildTimeoutMs
      ),
      onProviderSessionCreated: callbacks.bindProviderSession,
      correlation: plan.correlation,
    });
  }

  async finalizeSuccessfulBuild(
    input: FinalizeImageBuildInput
  ): Promise<ImageBuildProviderImageRef> {
    // A recorded operation is the only thing this delivery may act on: the
    // capture may already be running.
    if (input.operation) {
      return await this.awaitCapturedImage(input, input.operation);
    }
    return await this.submitCapture(input);
  }

  async cleanupCompletedBuild(input: CompletedImageBuildInput): Promise<void> {
    await this.resources.deleteBuildSandbox(input.providerSessionId, input.buildId, input.signal);
  }

  async cleanupFailedBuild(input: FailedImageBuildInput): Promise<void> {
    await this.resources.deleteBuildSandbox(input.providerSessionId, input.buildId, input.signal);
  }

  async deleteImage(input: DeleteImageInput): Promise<void> {
    await this.resources.deleteProviderImage(input.image.providerImageId, input.signal);
  }

  async recoverUnboundSource(
    input: RecoverUnboundSourceInput
  ): Promise<{ providerSessionId: string } | null> {
    const sandbox = await this.resources.findBuildSandbox(input.buildId, input.signal);
    return sandbox ? { providerSessionId: sandbox.id } : null;
  }

  async reconcileOrphanOperation(
    input: ReconcileOrphanOperationInput
  ): Promise<ReconcileOrphanOperationOutcome> {
    if (!input.providerSessionId) {
      // Nothing says which source an image under this name came from. Settling
      // here would drop the only record of one that may well be this build's,
      // so the obligation is kept for a pass that can decide.
      const image = await this.resources.getImage(input.operationRef, input.signal);
      return { type: image ? "pending" : "absent" };
    }
    const image = await this.resources.findBuildImage(
      input.operationRef,
      input.providerSessionId,
      input.signal
    );
    if (!image) return { type: "absent" };
    if (image.status === "ready" || image.status === "failed") {
      await this.resources.deleteProviderImage(image.id, input.signal);
      return { type: "deleted" };
    }
    // Still being produced: an artifact that becomes visible after this pass
    // is exactly what the retained obligation is for.
    return { type: "pending" };
  }

  /**
   * First delivery for a build: reserve the capture's name, and submit it.
   * The reservation is what authorizes the request, so nothing is submitted
   * without one.
   */
  private async submitCapture(input: FinalizeImageBuildInput): Promise<ImageBuildProviderImageRef> {
    // Reads the source's labels before anything destructive: ownership, and
    // the expiry that bounds how long the capture may be waited for.
    let source: DaytonaSandboxResponse | null;
    try {
      source = await this.resources.getBuildSandbox(
        input.providerSessionId,
        input.buildId,
        input.signal
      );
    } catch (error) {
      // This is a read before the capture is reserved or submitted. A
      // transient failure cannot have created an artifact, so a later
      // delivery may safely retry instead of failing and deleting the source.
      if (!isDaytonaUnavailable(error)) throw error;
      throw new ImageBuildFinalizationAttemptError(
        "Daytona build sandbox is temporarily unavailable",
        "definitely_not_created",
        { cause: error }
      );
    }
    if (!source) {
      throw new Error("Daytona build sandbox no longer exists");
    }

    const now = Date.now();
    const deadlineAt = captureDeadline(now, source);
    if (deadlineAt <= now) {
      // Reserving here would submit a capture and abandon it on the same
      // pass, leaving a request running against a source about to expire and
      // an obligation nothing can settle until that lifetime is up. A build
      // that ran this close to its source's expiry has simply run out of
      // time.
      throw new Error("Daytona build source expires before its capture could settle");
    }

    const operation: ImageBuildProviderOperation = {
      ref: await daytonaBuildResourceName("image", input.buildId),
      deadlineAt,
    };
    if (!(await input.reserveOperation(operation.ref, operation.deadlineAt))) {
      throw new ImageBuildFinalizationAttemptError(
        "Another delivery holds this build's capture reservation",
        "pending"
      );
    }

    try {
      await this.resources.captureBuildImage(input.providerSessionId, operation.ref, input.signal);
    } catch (error) {
      // Once the name is reserved, a request that may have reached Daytona
      // must be reconciled under that name. Failing the build would delete the
      // source of a capture that may still be running.
      if (!isLostDaytonaResponse(error)) throw error;
    }
    return await this.awaitCapturedImage(input, operation);
  }

  /**
   * Poll the reserved name until it names a completed image of this build.
   *
   * Absence is not failure: an image can appear well after its capture is
   * accepted. It becomes failure only once the operation's own deadline has
   * passed — the point past which the source it reads may no longer exist.
   * The deadline is the row's, fixed when the reservation was taken, so
   * redeliveries cannot extend it.
   */
  private async awaitCapturedImage(
    input: FinalizeImageBuildInput,
    operation: ImageBuildProviderOperation
  ): Promise<ImageBuildProviderImageRef> {
    const attemptDeadline = Date.now() + CAPTURE_OBSERVATION_MS;
    for (;;) {
      let image: DaytonaImageResponse | null;
      try {
        image = await this.resources.findBuildImage(
          operation.ref,
          input.providerSessionId,
          input.signal
        );
      } catch (error) {
        // An unreachable provider says nothing about the reserved artifact.
        // Keep the fixed operation deadline and let a later read decide.
        if (!isDaytonaUnavailable(error)) throw error;
        image = null;
      }
      if (image?.status === "ready") {
        return { providerImageId: image.id, providerSessionId: input.providerSessionId };
      }
      if (image?.status === "failed") {
        throw new Error(`Daytona image capture failed${image.error ? `: ${image.error}` : ""}`);
      }

      const now = Date.now();
      if (now >= operation.deadlineAt) {
        // The operation stays recorded on the row: an image that becomes
        // visible after this is maintenance's to reclaim.
        throw new ImageBuildFinalizationAttemptError(
          "Daytona image capture deadline exhausted",
          "ambiguous"
        );
      }
      if (now >= attemptDeadline) {
        throw new ImageBuildFinalizationAttemptError(
          `Daytona image capture is still ${image?.status ?? "unpublished"}`,
          "pending"
        );
      }
      await delayUnlessCancelled(CAPTURE_POLL_INTERVAL_MS, input.signal);
    }
  }
}

/**
 * When this build's capture must have settled.
 *
 * Bounded by the source's own expiry with cleanup headroom, because the
 * source is what a capture reads: waiting past its lifetime cannot produce an
 * artifact, only a stuck row. A source that reports no expiry falls back to
 * the shared finalization budget.
 */
function captureDeadline(now: number, source: DaytonaSandboxResponse): number {
  const graceDeadline = now + IMAGE_BUILD_FINALIZATION_GRACE_MS;
  const expiresAt = Date.parse(source.lifecycle_policy?.timeout_at ?? "");
  return Number.isFinite(expiresAt)
    ? Math.min(graceDeadline, expiresAt - CAPTURE_DEADLINE_HEADROOM_MS)
    : graceDeadline;
}
