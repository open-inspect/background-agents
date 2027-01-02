import {
  DEFAULT_FINAL_SNAPSHOT_BUFFER_MS,
  isSandboxProviderName,
} from "@open-inspect/shared/types/integrations";
import type { ServerMessage } from "@open-inspect/shared/types/server-messages";
import type { SandboxEvent } from "@open-inspect/shared/types/sandbox-events";
import {
  sandboxShutdownSchema,
  type SandboxShutdownState,
  type ShutdownRecoveryAction,
} from "@open-inspect/shared/types/sandbox-shutdown";
import type { AlarmScheduler, BackgroundTasks } from "../platform-ports";
import type { Logger } from "../logger";
import { SandboxSnapshotNotDeliveredError } from "../sandbox/provider";
import type { SandboxLifetime, SandboxProvider } from "../sandbox/provider";
import { parsePersistedSandboxSettings } from "../sandbox/settings";
import type {
  SandboxCheckpointFollowUp,
  SandboxCheckpointOutcome,
  SandboxExpiryOutcome,
  SandboxGeneration,
  SandboxResumeOutcome,
  SandboxRetirementOutcome,
  SandboxStartupDecision,
  SandboxWorkAdmission,
} from "../sandbox/lifecycle/ports";
import { ShutdownRecoveryRejectedError } from "../sandbox/lifecycle/ports";
import type { ShutdownLifecyclePolicy } from "../sandbox/lifecycle/shutdown-policy";
import { retentionEndsAt, type SandboxRetentionConfig } from "../sandbox/lifecycle/retention";
import { DEFAULT_HEARTBEAT_CONFIG, isDeadSandboxStatus } from "../sandbox/lifecycle/decisions";
import { interruptionMessage, SANDBOX_REPLACED_ERROR } from "./interruption-messages";
import { legacyShutdownRecord } from "./legacy-shutdown-record";
import type { SandboxShutdownStorage } from "./sandbox-ports";
import type { SessionCoreRepository } from "./session-core-repository";
import type { MessageRepository } from "./message-repository";
import type { MessageFailureService } from "./message-failure-service";
import type { SessionMessenger } from "./messenger";
import type { SessionWebSocketManager } from "./websocket-manager";
import type { EventRepository } from "./event-repository";
import { persistSessionWarning, stateDiscardedWarning } from "./session-warnings";
import { decideCheckpointSettlement, type CheckpointSettlement } from "./checkpoint-settlement";
import type {
  CaptureOperation,
  ShutdownRecord,
  ShutdownStore,
} from "./sandbox-shutdown-repository";

const STOP_MS = 60_000;
const CAPTURE_MS = 300_000;
const RETIRE_MS = 30_000;
const MARGIN_MS = 30_000;
/** How long a sandbox whose save failed is kept for another attempt. */
const RETRY_WINDOW_MS = 30 * 60_000;

/** Phases in which nothing is under way on a sandbox that has stopped. */
const EXPIRABLE_PHASES: ReadonlySet<ShutdownRecord["phase"]> = new Set([
  "running",
  "saved",
  "failed",
  "unknown",
]);

const RETIRED_REASON = "sandbox_retired";
const STOPPED_UNSAVED_ERROR =
  "The sandbox was stopped on request. Its work could not be saved, so unsaved changes are lost.";
const LOST_CHECKPOINT_ERROR = "Checkpoint result was lost during a control-plane restart.";
const UNCONFIRMED_CHECKPOINT_ERROR =
  "Checkpoint provider outcome is unknown; destructive follow-up remains held.";
const RELEASED_CHECKPOINT_WARNING =
  "An automatic save of this sandbox could not be confirmed. The sandbox is still running with your work and the session has resumed; the next save will include it.";

/** The provider never received the request, so the source is unchanged and nothing was captured. */
function undeliveredSaveError(error: SandboxSnapshotNotDeliveredError): string {
  return `The save request did not reach the provider, so nothing was captured and the sandbox is unchanged (${error.message}).`;
}

function undeliveredCheckpointWarning(error: SandboxSnapshotNotDeliveredError): string {
  return `An automatic save of this sandbox failed: ${undeliveredSaveError(error)} The sandbox is still running with your work and the session has resumed; the next save will include it.`;
}

class ShutdownDeadlineError extends Error {}

interface ShutdownDependencies {
  store: ShutdownStore;
  provider: SandboxProvider;
  sandbox: SandboxShutdownStorage;
  session: SessionCoreRepository;
  messages: MessageRepository;
  failures: MessageFailureService;
  messenger: SessionMessenger;
  /** Records the timeline warning that a released checkpoint commits with its release. */
  events: Pick<EventRepository, "createEventIfAbsent">;
  sockets: SessionWebSocketManager;
  alarm: AlarmScheduler;
  background: BackgroundTasks;
  /** Notifies the lifecycle boundary to re-evaluate queued work under current policy. */
  onLifecycleChange(): Promise<void>;
  /** Re-derives session status after any interrupted message has been persisted. */
  reconcileStatusFromMessages(): Promise<void>;
  retireAccess(): void;
  now?: () => number;
  log?: Logger;
}

/** One durable owner of planned stopping. Provider side effects never imply a saved receipt. */
export class SandboxShutdownCoordinator {
  private activeOperation: string | null = null;
  private checkpointOperationId: string | null = null;
  private checkpointGeneration: SandboxGeneration | null = null;
  private retiringOperation: string | null = null;
  private discardingOperation: string | null = null;
  private activeRestoreGeneration: SandboxGeneration | null = null;
  private readonly now: () => number;
  /** No request this instance did not make can have started after this. */
  private readonly constructedAtMs: number;

  constructor(private readonly deps: ShutdownDependencies) {
    this.now = deps.now ?? Date.now;
    this.constructedAtMs = this.now();
  }

  snapshot(): SandboxShutdownState | null {
    const state = this.normalizeInterruptedRestore();
    return state ? this.project(state) : null;
  }

  /** The public projection; it carries no provider handles or receipts. */
  private project(state: ShutdownRecord): SandboxShutdownState {
    const actions = this.availableRecoveryActions(state);
    return sandboxShutdownSchema.parse({
      ...state,
      savedAtMs: state.receipt?.savedAtMs ?? state.savedAtMs,
      hasRecoveryPoint: !!state.receipt,
      continuationPaused: this.continuationPaused(state),
      stopConfirmed: this.stopConfirmed(state),
      availableRecoveryActions: actions.filter((action) => action !== "discard"),
      discardAvailable: actions.includes("discard"),
    });
  }

  private current(state: ShutdownRecord): boolean {
    const row = this.deps.sandbox.getSandbox();
    return (
      row?.modal_sandbox_id === state.generation.sandboxId &&
      row.created_at === state.generation.createdAt
    );
  }

  private publish(state: ShutdownRecord): void {
    this.deps.store.write(state);
    this.announce(state);
  }

  /** Delivery cannot change the outcome of an already committed lifecycle operation. */
  private broadcast(message: ServerMessage): void {
    try {
      this.deps.messenger.broadcast(message);
    } catch (error) {
      this.deps.log?.warn("Sandbox lifecycle announcement failed", {
        event: "sandbox.announcement_failed",
        message_type: message.type,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private announce(state: ShutdownRecord): void {
    this.deps.log?.info("sandbox.preservation", {
      event: "sandbox.preservation",
      phase: state.phase,
      reason: state.reason,
      error: state.error,
      provider: this.deps.provider.name,
      sandbox_id: state.generation.sandboxId,
      generation_created_at: state.generation.createdAt,
      operation_id: state.operationId,
      expires_at_ms: state.expiresAtMs,
    });
    this.broadcast({ type: "sandbox_preservation", preservation: this.project(state) });
  }

  /**
   * Atomically reserves the sandbox row and shutdown ownership before provider
   * work. A reservation under a new sandbox ID (a spawn or snapshot restore)
   * revokes the runtime a processing prompt was dispatched to, so it fails
   * that prompt in the same transaction; an in-place resume keeps both.
   */
  reserveStartup(
    createdAt: number,
    lifecyclePolicy: ShutdownLifecyclePolicy,
    persistSandboxRow: () => void
  ): void {
    const previous = this.deps.store.read();
    const restoring =
      !!previous?.receipt &&
      (previous.phase === "saved" ||
        (previous.phase === "restoring" && previous.restoreInvoked !== true));
    let next!: ShutdownRecord;
    const { failure, warning } = this.deps.session.transaction(() => {
      const replacedSandboxId = this.deps.sandbox.getSandbox()?.modal_sandbox_id;
      persistSandboxRow();
      const row = this.deps.sandbox.getSandbox();
      if (!row?.modal_sandbox_id || row.created_at !== createdAt)
        throw new Error("Missing sandbox generation after reservation");
      next = {
        phase: restoring ? "restoring" : "running",
        generation: { sandboxId: row.modal_sandbox_id, createdAt },
        provider: this.deps.provider.name,
        providerObjectId: null,
        sourceRetired: previous?.sourceRetired === true || previous?.phase === "saved",
        lifetimeKind: "unknown",
        lifetimeSource: undefined,
        expiresAtMs: null,
        drainAtMs: null,
        generationReady: false,
        lifecyclePolicy,
        receipt: previous?.receipt,
        restoreInvoked: restoring ? false : undefined,
        priorStopUnconfirmed:
          previous?.phase === "saved"
            ? !this.stopConfirmed(previous) || undefined
            : previous?.priorStopUnconfirmed,
      };
      this.deps.store.write(next);
      // The manager infers lost state from a heartbeat, which a failed resume clears.
      const notice = previous?.retentionEnded ? stateDiscardedWarning(previous.generation) : null;
      const warning =
        notice &&
        persistSessionWarning(this.deps.events, notice.message, notice.eventId, this.now());
      if (row.modal_sandbox_id === replacedSandboxId) return { failure: null, warning };
      const message = this.deps.messages.getProcessingMessage();
      const failure = message
        ? this.deps.failures.record(message.id, SANDBOX_REPLACED_ERROR, this.now(), "processing")
        : null;
      return { failure, warning };
    });
    this.activeRestoreGeneration = restoring ? next.generation : null;
    this.announce(next);
    if (warning) this.broadcast({ type: "sandbox_event", event: warning });
    if (failure) {
      this.deps.failures.deliver(failure);
      this.broadcast({ type: "processing_status", isProcessing: false });
      this.deps.background.submit(() => this.deps.reconcileStatusFromMessages(), {
        name: "sandbox.replaced_prompt_status",
      });
    }
    if (next.lifecyclePolicy === "legacy") {
      this.deps.log?.warn("Restoring existing sandbox under legacy lifecycle policy", {
        event: "sandbox.preservation_legacy_lifecycle",
        sandbox_id: next.generation.sandboxId,
      });
    }
  }

  /** Persist uncertainty before restore/resume can create or reactivate execution. */
  markRecoveryInvoked(generation: SandboxGeneration, providerObjectId?: string): void {
    const state = this.deps.store.read();
    if (!state || !this.current(state) || !this.matches(state, generation))
      throw new Error("Saved sandbox restore generation was superseded");
    this.activeRestoreGeneration = generation;
    this.publish({
      ...state,
      restoreInvoked: true,
      // Only retained resume reactivates the source described by the receipt.
      sourceRetired: providerObjectId ? false : state.sourceRetired,
      providerObjectId: providerObjectId ?? state.providerObjectId,
    });
  }

  /** The pending reference belongs to this generation, unlike a row handle left by a prior one. */
  async recordPendingProviderHandle(
    generation: SandboxGeneration,
    reference: string,
    lifetime: Extract<SandboxLifetime, { kind: "finite" }>
  ): Promise<"registered" | "expired" | "superseded"> {
    const state = this.deps.store.read();
    if (!state || !this.current(state) || !this.matches(state, generation)) return "superseded";
    const settings = parsePersistedSandboxSettings(
      this.deps.session.getSession()?.sandbox_settings ?? null
    );
    const expiresAtMs = lifetime.expiresAtMs;
    const drainAtMs =
      state.lifecyclePolicy === "legacy"
        ? null
        : expiresAtMs - (settings.finalSnapshotBufferMs ?? DEFAULT_FINAL_SNAPSHOT_BUFFER_MS);
    if (drainAtMs !== null && this.now() >= drainAtMs) return "expired";
    const next: ShutdownRecord = {
      ...state,
      providerObjectId: reference,
      sourceRetired: false,
      lifetimeKind: "finite",
      lifetimeSource: lifetime.source,
      expiresAtMs,
      drainAtMs,
    };
    this.publish(next);
    if (next.phase === "running" && next.drainAtMs !== null)
      await this.deps.alarm.schedule(next.drainAtMs);
    return "registered";
  }

  async recordProviderStartup(
    generation: SandboxGeneration,
    lifetime: SandboxLifetime
  ): Promise<void> {
    const state = this.deps.store.read();
    if (
      !state ||
      !this.current(state) ||
      state.generation.createdAt !== generation.createdAt ||
      state.generation.sandboxId !== generation.sandboxId
    )
      return;
    const row = this.deps.sandbox.getSandbox();
    const settings = parsePersistedSandboxSettings(
      this.deps.session.getSession()?.sandbox_settings ?? null
    );
    const buffer = settings.finalSnapshotBufferMs ?? DEFAULT_FINAL_SNAPSHOT_BUFFER_MS;
    const lifetimeToRecord =
      state.lifetimeKind === "finite" &&
      state.expiresAtMs !== null &&
      (lifetime.kind !== "finite" || state.expiresAtMs <= lifetime.expiresAtMs)
        ? {
            kind: "finite" as const,
            expiresAtMs: state.expiresAtMs,
            source: state.lifetimeSource,
          }
        : lifetime;
    const expiresAtMs = lifetimeToRecord.kind === "finite" ? lifetimeToRecord.expiresAtMs : null;
    const legacy = state.lifecyclePolicy === "legacy";
    const next: ShutdownRecord = {
      ...state,
      phase: state.phase === "restoring" ? "running" : state.phase,
      restoreInvoked: undefined,
      stopConfirmed: false,
      priorStopUnconfirmed: undefined,
      providerObjectId: row?.modal_object_id ?? null,
      sourceRetired: false,
      lifetimeKind: lifetimeToRecord.kind,
      lifetimeSource: lifetimeToRecord.kind === "finite" ? lifetimeToRecord.source : undefined,
      expiresAtMs,
      drainAtMs: legacy || expiresAtMs === null ? null : expiresAtMs - buffer,
    };
    this.publish(next);
    if (legacy) {
      this.notifyLifecycleChange();
      return;
    }
    if (next.lifetimeKind === "unknown") {
      this.fail(
        next,
        "unknown",
        "Provider expiry could not be established; automatic dispatch is held."
      );
      return;
    }
    if (next.phase !== "running") return;
    this.bindGeneration(next);
    if (next.drainAtMs !== null) {
      if (this.now() >= next.drainAtMs) await this.requestShutdown("sandbox_lifetime_expiring");
      else await this.deps.alarm.schedule(next.drainAtMs);
    }
    this.notifyLifecycleChange();
  }

  /** Bridge recovery replaces only the pending handle, leaving the lifetime and restore hold intact. */
  recordResolvedProviderHandle(
    generation: SandboxGeneration,
    expectedReference: string,
    providerObjectId: string
  ): void {
    const state = this.deps.store.read();
    const row = this.deps.sandbox.getSandbox();
    if (
      !state ||
      !this.current(state) ||
      !this.matches(state, generation) ||
      state.providerObjectId !== expectedReference ||
      row?.modal_object_id !== providerObjectId
    )
      return;
    this.publish({ ...state, providerObjectId });
  }

  runtimeReady(version?: 1): void {
    const state = this.deps.store.read();
    if (!state || !this.current(state)) return;
    const next = { ...state, runtimeReady: true, protocolVersion: version };
    this.publish(next);
    if (state.lifecyclePolicy === "legacy") {
      this.notifyLifecycleChange();
      return;
    }
    if (version !== 1) {
      this.fail(
        next,
        "failed",
        "This sandbox runtime does not support confirmed graceful shutdown. Upgrade the runtime before resuming work."
      );
      return;
    }
    this.bindGeneration(next);
  }

  private bindGeneration(state: ShutdownRecord): void {
    const socket = this.deps.sockets.getSandboxSocket();
    if (socket && state.protocolVersion === 1) {
      this.deps.sockets.send(socket, { type: "sandbox_generation", generation: state.generation });
    }
  }

  generationReady(event: Extract<SandboxEvent, { type: "sandbox_generation_ready" }>): void {
    const state = this.deps.store.read();
    if (!state || !this.matches(state, event.generation) || !this.current(state)) return;
    this.publish({ ...state, generationReady: true });
    if (state.phase === "draining") this.kickAdvance();
    else this.notifyLifecycleChange();
  }

  /** Synchronous admission gate; call again after every dispatch-path await. */
  admissionDecision(): SandboxWorkAdmission {
    const state = this.normalizeInterruptedRestore();
    if (!state) return "unmanaged";
    if (state.phase === "saved" && this.continuationPaused(state)) return "held";
    if (state.phase === "saved") return "restore_required";
    if (state.phase === "restoring" && !state.restoreInvoked) return "restore_required";
    if (state.phase !== "running" || !this.current(state)) return "held";
    if (!this.providerMatches(state)) return "held";
    if (state.restoreInvoked) return "held";
    // The runtime reported a fatal error; only its shutdown may follow.
    if (state.runtimeFailure) return "held";
    if (state.lifecyclePolicy === "legacy") {
      return state.checkpointInFlight ? "held" : "ready";
    }
    // A runtime that never became ready served no work, so its death is a
    // failed boot: the spawn path retries it (restoring any saved state)
    // under the circuit breaker. Unknown shutdown state never does.
    const row = this.deps.sandbox.getSandbox();
    if (!state.runtimeReady && row && isDeadSandboxStatus(row.status)) return "spawn_required";
    if (state.drainAtMs !== null && this.now() >= state.drainAtMs) {
      this.deps.background.submit(() => this.requestShutdown("sandbox_lifetime_expiring"), {
        name: "sandbox.preserve",
      });
      return "held";
    }
    return state.lifetimeKind !== "unknown" && state.generationReady && !state.checkpointInFlight
      ? "ready"
      : "held";
  }

  isHolding(): boolean {
    const state = this.normalizeInterruptedRestore();
    if (
      state?.phase === "restoring" &&
      (!state.restoreInvoked ||
        (this.activeRestoreGeneration && this.matches(state, this.activeRestoreGeneration)))
    )
      return false;
    const phase = state?.phase;
    return (
      state?.checkpointInFlight === true ||
      (state !== null && phase === "saved" && this.continuationPaused(state)) ||
      (phase !== undefined && phase !== "running" && phase !== "saved")
    );
  }

  startupDecision(): SandboxStartupDecision {
    const state = this.normalizeInterruptedRestore();
    if (!state) return { kind: "normal" };
    if (this.recordedOnOtherProvider(state)) {
      const reason = this.recordedOnRetiredProvider(state)
        ? "The sandbox provider that saved this session is no longer supported"
        : "The configured sandbox provider changed";
      if (state.phase !== "unknown") this.fail(state, "unknown", reason);
      return { kind: "hold", reason };
    }
    if (!this.current(state))
      return { kind: "hold", reason: "Sandbox generation changed during graceful shutdown" };
    const receipt =
      (state.phase === "saved" && !this.continuationPaused(state)) ||
      (state.phase === "restoring" && !state.restoreInvoked)
        ? state.receipt
        : undefined;
    if (receipt?.kind === "snapshot")
      return {
        kind: "restore_snapshot",
        snapshotId: receipt.artifactId,
        runtimeVersion: receipt.runtimeVersion,
      };
    if (receipt?.kind === "retained")
      return {
        kind: "resume_retained",
        providerObjectId: receipt.artifactId,
        runtimeVersion: receipt.runtimeVersion,
      };
    return this.isHolding()
      ? { kind: "hold", reason: state.error ?? "Sandbox shutdown is held" }
      : { kind: "normal" };
  }

  /**
   * Holds a failed boot of the source a retained receipt names, as a failed
   * retained resume is held, and records that source so recovery can retire
   * and resume it: an ordinary resume reserves its generation without a
   * provider handle. Holds nothing and resolves false for any other object.
   */
  holdFailedRetainedBoot(error: string, generation: SandboxGeneration): boolean {
    const state = this.deps.store.read();
    const source = state?.receipt?.kind === "retained" ? state.receipt.artifactId : null;
    if (!state || !source || this.deps.sandbox.getSandbox()?.modal_object_id !== source)
      return false;
    if (this.current(state) && this.matches(state, generation))
      this.deps.store.write({ ...state, providerObjectId: source });
    this.holdFailedRecovery(error, generation);
    return true;
  }

  holdFailedRecovery(error: string, generation?: SandboxGeneration): void {
    const state = this.deps.store.read();
    const row = this.deps.sandbox.getSandbox();
    if (
      !row?.modal_sandbox_id ||
      (generation &&
        (row.modal_sandbox_id !== generation.sandboxId ||
          row.created_at !== generation.createdAt)) ||
      (state && !this.current(state))
    )
      return;
    if (!state?.receipt && !row.snapshot_image_id) return;
    // Old snapshot projections lack receipt provenance. Retain them in place,
    // without fabricating a verified receipt or permission to restore.
    this.fail(
      {
        ...(state ?? legacyShutdownRecord(row, this.deps.provider.name)),
        sourceRetired: state?.sourceRetired === true || state?.phase === "saved",
      },
      "unknown",
      `Saved sandbox could not be restored: ${error}. No fresh sandbox was substituted. The snapshot reference is retained; contact your operator for recovery or start a separate session.`
    );
  }

  /** Only an explicit authenticated, currently eligible user choice may leave a hold. */
  async recover(action: ShutdownRecoveryAction): Promise<void> {
    const state = this.normalizeInterruptedRestore();
    if (!state || !this.availableRecoveryActions(state).includes(action))
      throw new ShutdownRecoveryRejectedError();
    if (action === "discard") {
      await this.discard(state);
      return;
    }
    if (state.phase === "saved" && this.continuationPaused(state)) {
      this.releasePause(state);
      return;
    }
    if (action === "retry") {
      await this.retryCapture(state);
      return;
    }
    const next = this.beginRetirement(state, "restore_saved_state", false);
    if (this.lifetimeEnded(state)) {
      // The hard provider deadline independently proves the old execution ended.
      this.finish(next, true);
    } else if (state.providerObjectId && this.canStopSource()) {
      // Stop a known source even when retirement was recorded: an interrupted
      // restore keeps the proof about the source it replaced, not its own.
      await this.retire(next);
    } else if (state.sourceRetired) this.finish(next, this.executionEnded(state));
    else
      this.fail(
        next,
        "unknown",
        "The source provider handle is unknown; retirement cannot be verified."
      );
  }

  private releasePause(state: ShutdownRecord): void {
    this.publish({ ...state, continuationPaused: false });
    this.notifyLifecycleChange();
  }

  /**
   * Continues a saved, paused session. Unlike `recover`, it refuses every hold
   * whose recovery could lose unsaved work, so it needs no human judgement.
   */
  resumePaused(): SandboxResumeOutcome {
    const state = this.normalizeInterruptedRestore();
    if (!state || state.phase === "running" || state.phase === "restoring") return "not_paused";
    if (state.phase !== "saved") return "unavailable";
    if (!this.continuationPaused(state)) return "not_paused";
    if (!this.availableRecoveryActions(state).includes("restore_saved")) return "unavailable";
    this.releasePause(state);
    return "resumed";
  }

  /**
   * Stops the sandbox and reports whether the provider confirmed it. A save is
   * attempted first and never discarded: a held sandbox is stopped only once
   * its automatic save retries are over. Safe to repeat until it is confirmed.
   */
  async retireSandbox(): Promise<SandboxRetirementOutcome> {
    const state = this.normalizeInterruptedRestore();
    if (!state) return this.deps.sandbox.getSandbox()?.modal_sandbox_id ? "unconfirmed" : "stopped";
    if (!this.current(state) || this.recordedOnOtherProvider(state)) return "unconfirmed";
    if (state.phase === "running") {
      // Without a handle a shutdown could neither save nor stop anything, only block a respawn.
      if (!this.stopConfirmed(state) && state.providerObjectId)
        await this.requestShutdown(RETIRED_REASON, "retire");
      return this.retirementOutcome();
    }
    const paused = { ...state, continuationPaused: true };
    if (state.phase !== "restoring" && !this.continuationPaused(state)) this.publish(paused);
    if (["saved", "failed", "unknown", "restoring"].includes(state.phase))
      await this.retireHeld(paused);
    // A restart can fall between a shutdown step and the alarm that continues it.
    else await this.advance();
    return this.retirementOutcome();
  }

  private retirementOutcome(): SandboxRetirementOutcome {
    const state = this.deps.store.read()!;
    if (this.stopConfirmed(state)) return "stopped";
    // The provider accepted the stop but had not finished it when last asked.
    if (
      state.sourceRetired === true &&
      this.hasStoppableSource(state) &&
      (state.phase === "saved" || state.error === STOPPED_UNSAVED_ERROR)
    )
      return "stopping";
    switch (state.phase) {
      case "draining":
      case "prepared":
      case "capturing":
      case "retiring":
        return "stopping";
      case "failed":
      case "unknown":
        return this.activeOperation !== null ||
          this.canAutomaticallyRetryCapture(state) ||
          this.checkpointUnsettled(state)
          ? "stopping"
          : "unconfirmed";
      default:
        return "unconfirmed";
    }
  }

  private async retireHeld(held: ShutdownRecord): Promise<void> {
    if (
      this.discardingOperation !== null ||
      this.activeOperation !== null ||
      this.checkpointUnsettled(held) ||
      this.canAutomaticallyRetryCapture(held)
    )
      return;
    if (this.stopConfirmed(held)) return;
    const ended = this.executionEnded(held);
    if (!ended && !this.hasStoppableSource(held)) return;
    if (!ended && this.now() < this.lostCheckpointEndsAt(held)) return;
    // A discard cut off by a restart gave up the work, so nothing is saved. Completing it
    // releases queued work, which stays with whoever chose it.
    if (held.discarding) {
      await this.stopUnsaved(held, ended);
      return;
    }
    let state: ShutdownRecord = ended
      ? held
      : {
          ...this.withoutEstimatedExpiry(held),
          checkpointInFlight: false,
          captureOp: undefined,
        };
    if (!ended && this.isSaveOwed(state)) {
      await this.captureOwed(state);
      const current = this.deps.store.read();
      if (!current || !this.isSaveAbandoned(current)) return;
      state = current;
    }
    if (this.isReceiptOfLatestWork(state)) {
      const next = this.beginRetirement(state, RETIRED_REASON, true);
      if (ended) this.finish(next, true);
      else await this.retire(next);
      return;
    }
    await this.stopUnsaved(state, ended);
  }

  /**
   * A checkpoint whose result a restart lost may still be capturing until its
   * settle time. Afterwards it says nothing about the work, which is saved anew.
   */
  private lostCheckpointEndsAt(state: ShutdownRecord): number {
    return state.checkpointInFlight ? (state.captureOp?.settleAtMs ?? 0) : 0;
  }

  /**
   * Only a provider's own deadline ends the sandbox, so an estimated one must
   * not cut short a save or its retries while the sandbox still runs.
   */
  private withoutEstimatedExpiry(state: ShutdownRecord): ShutdownRecord {
    return state.lifetimeSource === "conservative_start_bound"
      ? { ...state, lifetimeKind: "unknown", lifetimeSource: undefined, expiresAtMs: null }
      : state;
  }

  private async captureOwed(state: ShutdownRecord): Promise<void> {
    const now = this.now();
    this.fenceRuntime();
    await this.capture({
      ...state,
      error: undefined,
      reason: state.reason ?? RETIRED_REASON,
      operationId: crypto.randomUUID(),
      // The retry window starts with the first attempt to save, not with an older shutdown.
      stopByMs: state.captureFailure ? (state.stopByMs ?? now) : now,
      ...this.emergencyWindow(state, now),
    });
  }

  /**
   * Stops a source whose latest work was not saved. The record stays held, and
   * an older recovery point stays with it: restoring that one loses work, so it
   * remains a person's choice.
   */
  private async stopUnsaved(state: ShutdownRecord, ended: boolean): Promise<void> {
    if (this.activeOperation !== null) return;
    let stopConfirmed = ended;
    if (!ended) {
      // Held for the whole stop, so no save can start on the source it destroys.
      this.activeOperation = crypto.randomUUID();
      try {
        stopConfirmed = await this.stopSource(
          state,
          state.providerObjectId!,
          RETIRED_REASON,
          "destroy",
          this.now() + RETIRE_MS
        );
      } catch (error) {
        this.deps.log?.warn("Sandbox stop could not be confirmed", {
          event: "sandbox.retirement_unconfirmed",
          sandbox_id: state.generation.sandboxId,
          error: error instanceof Error ? error.message : String(error),
        });
        return;
      } finally {
        this.activeOperation = null;
      }
    }
    const current = this.deps.store.read();
    if (!current || !this.owns(state) || current.discarding !== state.discarding) return;
    this.recordStopped({
      ...current,
      sourceRetired: true,
      stopConfirmed,
      error: STOPPED_UNSAVED_ERROR,
    });
  }

  /**
   * A held source may still have work that no shutdown capture has tried to
   * save: a failed watchdog checkpoint, for one, leaves the source running.
   * So may one whose failed capture can still be retried. Where stopping is
   * what saves, every attempt to stop is first one to save.
   */
  private isSaveOwed(state: ShutdownRecord): boolean {
    return (
      (state.phase === "failed" || state.phase === "unknown") &&
      (state.captureFailure !== true ||
        this.isStopTheSave() ||
        this.canAutomaticallyRetryCapture(state)) &&
      this.isSourceCapturable(state)
    );
  }

  /**
   * The attempts to stop and keep a source are over. One that holds an earlier
   * recovery point is itself that recovery point, so it is never given up.
   */
  private isSaveAbandoned(state: ShutdownRecord): boolean {
    return (
      this.current(state) &&
      this.isStopTheSave() &&
      state.captureFailure === true &&
      !state.discarding &&
      !state.receipt &&
      this.now() >= state.stopByMs! + RETRY_WINDOW_MS
    );
  }

  /** Restoring the receipt loses no work: nothing ran after it, or it is the sandbox itself. */
  private isReceiptOfLatestWork(state: ShutdownRecord): boolean {
    if (!state.receipt) return false;
    return (
      state.phase === "saved" ||
      state.receipt.kind === "retained" ||
      // Cleared once a restored sandbox starts; until then no work ran in it.
      state.restoreInvoked !== undefined ||
      (this.receiptCoversSource(state) && state.receipt.captureKind !== "checkpoint")
    );
  }

  /** Evidence, other than a provider stop, that nothing of this generation still runs. */
  private executionEnded(state: ShutdownRecord): boolean {
    // Only an explicit `false` proves the restore never reached the provider: a fresh
    // start leaves it unset and inherits `sourceRetired` from the generation before.
    return (
      this.lifetimeEnded(state) ||
      (state.sourceRetired === true &&
        state.restoreInvoked === false &&
        !state.priorStopUnconfirmed)
    );
  }

  private hasStoppableSource(state: ShutdownRecord): boolean {
    return !!state.providerObjectId && this.canStopSource() && !this.isHandleStale(state);
  }

  /** After an interrupted restore the handle may still name the replaced source, not the new one. */
  private isHandleStale(state: ShutdownRecord): boolean {
    return state.restoreInvoked === true && state.sourceRetired === true;
  }

  private stopConfirmed(state: ShutdownRecord): boolean {
    // Records saved before `stopConfirmed` was written: only an interrupted restore,
    // which `isHandleStale` recognizes, could be saved without stopping its own source,
    // and only EC2 saves were recorded while the instance could still be stopping.
    return (
      state.stopConfirmed ??
      (state.phase === "saved" && !this.isHandleStale(state) && state.receipt?.provider !== "ec2")
    );
  }

  /** Stopping this provider's sandbox is what saves it, as it takes no snapshots. */
  private isStopTheSave(): boolean {
    const { supportsPersistentResume, supportsSnapshots } = this.deps.provider.capabilities;
    return !!supportsPersistentResume && !supportsSnapshots;
  }

  /** The hard provider deadline proves on its own that the execution ended. */
  private lifetimeEnded(state: ShutdownRecord): boolean {
    return (
      state.lifetimeSource === "provider" &&
      state.expiresAtMs !== null &&
      this.now() >= state.expiresAtMs
    );
  }

  /** A checkpoint may still be capturing this source, so nothing may stop it yet. */
  private checkpointUnsettled(state: ShutdownRecord): boolean {
    return (
      this.checkpointOperationId !== null ||
      (state.checkpointInFlight === true && this.settles(state.captureOp))
    );
  }

  private beginRetirement(
    state: ShutdownRecord,
    reason: string,
    continuationPaused: boolean
  ): ShutdownRecord {
    const next: ShutdownRecord = {
      ...state,
      phase: "retiring",
      reason,
      error: undefined,
      continuationPaused,
      operationId: crypto.randomUUID(),
      retireByMs: this.now() + RETIRE_MS,
    };
    this.publish(next);
    return next;
  }

  private availableRecoveryActions(state: ShutdownRecord): ShutdownRecoveryAction[] {
    if (!this.current(state)) return [];
    if (this.recordedOnOtherProvider(state)) {
      // A supported provider can be configured again to recover the record. A
      // removed one never can, so holding protects nothing: its unreachable
      // state may only be abandoned, and only by an explicit choice.
      if (!this.recordedOnRetiredProvider(state) || this.checkpointOperationId !== null) return [];
      return state.discarding && this.discardingOperation !== null ? [] : ["discard"];
    }
    if (state.phase === "failed" || state.phase === "unknown") {
      // A claimed discard can only be completed, and is resubmittable only
      // when no call in this instance is still stopping its source.
      if (state.discarding) return this.discardingOperation === null ? ["discard"] : [];
      const actions: ShutdownRecoveryAction[] = [];
      if (this.canRetryShutdown(state)) actions.push("retry");
      if (this.canRestoreSaved(state)) actions.push("restore_saved");
      if (this.canDiscard(state)) actions.push("discard");
      return actions;
    }
    if (state.phase === "saved" && this.continuationPaused(state))
      return this.canRestoreSaved(state) ? ["restore_saved"] : [];
    return [];
  }

  /** The record names a provider other than the configured one. */
  private recordedOnOtherProvider(state: ShutdownRecord): boolean {
    return (
      (state.provider !== undefined && state.provider !== this.deps.provider.name) ||
      (!!state.receipt && state.receipt.provider !== this.deps.provider.name)
    );
  }

  /** Every other provider the record names has been removed from this build. */
  private recordedOnRetiredProvider(state: ShutdownRecord): boolean {
    return [state.provider, state.receipt?.provider].every(
      (name) =>
        name === undefined || name === this.deps.provider.name || !isSandboxProviderName(name)
    );
  }

  private canRestoreSaved(state: ShutdownRecord): boolean {
    if (this.checkpointUnsettled(state)) return false;
    if (!state.receipt || state.receipt.provider !== this.deps.provider.name) return false;
    return (
      state.phase === "saved" ||
      state.sourceRetired === true ||
      this.lifetimeEnded(state) ||
      (!!state.providerObjectId && this.canStopSource())
    );
  }

  /**
   * Another capture of a source that may still hold unsaved work. It needs no
   * runtime, so it is offered whether or not the runtime responds. The source
   * is kept for it until a fixed time after the shutdown began, which retries
   * do not extend.
   */
  private canRetryShutdown(state: ShutdownRecord): boolean {
    const now = this.now();
    return (
      this.isSourceCapturable(state) &&
      state.stopByMs !== undefined &&
      state.captureByMs !== undefined &&
      now < state.stopByMs + RETRY_WINDOW_MS &&
      this.emergencyWindow(state, now).captureByMs > now + MARGIN_MS
    );
  }

  /** The provider can capture this source, and it may hold work no shutdown has saved. */
  private isSourceCapturable(state: ShutdownRecord): boolean {
    const provider = this.deps.provider;
    const canCapture =
      (provider.capabilities.supportsPersistentResume === true && this.canStopSource()) ||
      (provider.capabilities.supportsSnapshots === true && !!provider.takeSnapshot);
    return (
      canCapture &&
      !state.discarding &&
      !state.restoreInvoked &&
      !state.checkpointInFlight &&
      state.sourceRetired !== true &&
      !!state.providerObjectId &&
      (!this.receiptCoversSource(state) || state.receipt?.captureKind === "checkpoint")
    );
  }

  private canAutomaticallyRetryCapture(state: ShutdownRecord): boolean {
    return (
      state.captureFailure === true &&
      this.current(state) &&
      (state.provider === undefined || state.provider === this.deps.provider.name) &&
      (!state.receipt || state.receipt.provider === this.deps.provider.name) &&
      this.canRetryShutdown(state)
    );
  }

  private async scheduleCaptureRetry(state: ShutdownRecord): Promise<void> {
    if (this.owns(state) && this.canAutomaticallyRetryCapture(state))
      await this.deps.alarm.schedule(state.captureByMs!);
  }

  /** Captures the held source again under a new operation, without waiting for its runtime. */
  private async retryCapture(
    state: ShutdownRecord,
    trigger?: "alarm" | "reconnect"
  ): Promise<void> {
    if (this.activeOperation !== null || !this.owns(state) || !this.canRetryShutdown(state)) return;
    if (trigger)
      this.deps.log?.info("Retrying a failed sandbox save", {
        event: "sandbox.preservation_retry",
        trigger,
        operation_id: state.operationId,
        reason: state.reason,
      });
    const next: ShutdownRecord = {
      ...state,
      error: undefined,
      operationId: crypto.randomUUID(),
      ...this.emergencyWindow(state, this.now()),
    };
    this.fenceRuntime();
    await this.capture(next);
  }

  /**
   * Nothing may still write to the source once it is discarded, so a known
   * source must be stoppable. Recorded retirement is trusted only when it is
   * not: it may describe an earlier source than an interrupted restore created.
   */
  private canDiscard(state: ShutdownRecord): boolean {
    return (
      !this.checkpointUnsettled(state) &&
      (!state.providerObjectId || this.canStopSource() || state.sourceRetired === true)
    );
  }

  private canStopSource(): boolean {
    return (
      this.deps.provider.capabilities.supportsExplicitStop === true &&
      !!this.deps.provider.stopSandbox
    );
  }

  /** The receipt was captured from this generation's source rather than carried from an earlier one. */
  private receiptCoversSource(state: ShutdownRecord): boolean {
    return !!state.receipt && state.receipt.savedAtMs >= state.generation.createdAt;
  }

  /** One absolute budget for a capture that does not wait for the runtime. */
  private emergencyWindow(
    state: ShutdownRecord | null,
    now: number
  ): { captureByMs: number; retireByMs: number } {
    const end = Math.min(state?.expiresAtMs ?? Infinity, now + CAPTURE_MS + RETIRE_MS + MARGIN_MS);
    return { captureByMs: end - RETIRE_MS - MARGIN_MS, retireByMs: end - MARGIN_MS };
  }

  /**
   * A runtime refused at reconnect normally exits, which ends its sandbox.
   * While a capture needs that sandbox the runtime is told to retry instead,
   * including a watchdog checkpoint this instance is still taking: the
   * provider aborts a snapshot of a sandbox that is shutting down.
   * A save that failed while the runtime was unresponsive is attempted again
   * now that it is back, at most once per capture window.
   */
  onRefusedReconnect(): "retry" | "exit" {
    const state = this.deps.store.read();
    if (!state || !this.current(state)) return "exit";
    if (state.phase === "draining" || state.phase === "prepared" || state.phase === "capturing")
      return "retry";
    if (
      state.checkpointInFlight &&
      this.checkpointGeneration !== null &&
      this.matches(state, this.checkpointGeneration)
    )
      return "retry";
    if ((state.phase !== "failed" && state.phase !== "unknown") || !this.canRetryShutdown(state))
      return "exit";
    if (
      this.activeOperation === null &&
      this.canAutomaticallyRetryCapture(state) &&
      this.now() >= state.captureByMs!
    ) {
      this.deps.background.submit(() => this.retryCapture(state, "reconnect"), {
        name: "sandbox.preservation_retry",
      });
    }
    return "retry";
  }

  /**
   * Explicitly abandons unsaved work: stops the source, then leaves a record
   * with no receipt and no provider handle so the next start is fresh.
   */
  private async discard(state: ShutdownRecord): Promise<void> {
    // Claimed durably before any provider I/O, so no other recovery can act on
    // this source while it is being stopped, including after a restart.
    const claim: ShutdownRecord = { ...state, discarding: crypto.randomUUID(), error: undefined };
    this.discardingOperation = claim.discarding!;
    let isStopConfirmed = this.stopConfirmed(state) || this.executionEnded(state);
    try {
      this.publish(claim);
      // Another provider's handle is never this provider's to stop. Discard
      // reaches here with one only for a removed provider, whose sources are gone.
      if (claim.providerObjectId && this.canStopSource() && !this.recordedOnOtherProvider(claim)) {
        try {
          const isStopFinished = await this.stopSource(
            claim,
            claim.providerObjectId,
            "discard",
            "destroy",
            this.now() + RETIRE_MS
          );
          isStopConfirmed ||= isStopFinished && !this.isHandleStale(state);
        } catch {
          if (this.ownsDiscard(claim)) {
            const error = "The sandbox could not be stopped, so nothing was discarded. Try again.";
            this.publish({ ...claim, discarding: undefined, error });
            this.broadcast({ type: "sandbox_warning", message: error });
          }
          return;
        }
      }
      if (this.ownsDiscard(claim)) this.completeDiscard(claim, "requested", isStopConfirmed);
    } finally {
      this.discardingOperation = null;
    }
  }

  private ownsDiscard(claim: ShutdownRecord): boolean {
    const current = this.deps.store.read();
    return this.current(claim) && current?.discarding === claim.discarding;
  }

  /**
   * Gives up a stopped sandbox whose retention has ended, so the next start is
   * fresh. Unlike `discard`, nothing needs stopping first, so the session lets
   * go before its caller deletes the source: there is no window in which a
   * prompt could resume it, and nothing to finish after a restart.
   */
  expireStopped(providerObjectId: string, retention: SandboxRetentionConfig): SandboxExpiryOutcome {
    const row = this.deps.sandbox.getSandbox();
    const state = this.normalizeInterruptedRestore();
    const references = [row?.modal_object_id, state?.providerObjectId, state?.receipt?.artifactId];
    if (!row || !references.includes(providerObjectId)) return "unreferenced";

    if (
      !state ||
      !this.current(state) ||
      this.recordedOnOtherProvider(state) ||
      !EXPIRABLE_PHASES.has(state.phase) ||
      // Only a running record needs the row to say it stopped: nothing updates
      // the row of a save or restore whose outcome was lost.
      (state.phase === "running" && !isDeadSandboxStatus(row.status)) ||
      this.discardingOperation !== null ||
      !this.canDiscard(state) ||
      this.canRetryShutdown(state) ||
      this.deps.messages.getPendingOrProcessingCount() > 0
    )
      return "in_use";

    // A save whose confirmation was lost left no receipt; the last sign of
    // life bounds when such a sandbox stopped.
    const stoppedAtMs = Math.max(
      row.created_at,
      row.last_activity ?? 0,
      row.last_heartbeat ?? 0,
      state.receipt?.savedAtMs ?? 0
    );
    if (this.now() < retentionEndsAt(this.deps.session.getSession()!, stoppedAtMs, retention))
      return "retained";
    // The caller found this sandbox stopped, which proves it for the one the record names.
    const isOwnSource =
      !this.isHandleStale(state) &&
      providerObjectId === (state.providerObjectId ?? state.receipt?.artifactId);
    this.completeDiscard(
      state,
      "retention_ended",
      isOwnSource || this.stopConfirmed(state) || this.executionEnded(state)
    );
    return "expired";
  }

  private completeDiscard(
    state: ShutdownRecord,
    reason: "requested" | "retention_ended",
    stopConfirmed: boolean
  ): void {
    const next: ShutdownRecord = {
      phase: "running",
      generation: state.generation,
      provider: this.deps.provider.name,
      providerObjectId: null,
      sourceRetired: true,
      stopConfirmed,
      lifetimeKind: "unknown",
      expiresAtMs: null,
      drainAtMs: null,
      generationReady: false,
      lifecyclePolicy: state.lifecyclePolicy,
      ...(reason === "retention_ended" ? { retentionEnded: true } : {}),
    };
    this.deps.session.transaction(() => {
      if (!this.deps.sandbox.discardSandboxState(state.generation))
        throw new Error("Sandbox generation was superseded");
      this.deps.store.write(next);
    });
    this.deps.log?.info("Sandbox discarded", {
      event: "sandbox.discarded",
      reason,
      sandbox_id: state.generation.sandboxId,
      previous_phase: state.phase,
      had_recovery_point: !!state.receipt,
    });
    this.announce(next);
    this.deps.retireAccess();
    this.broadcast({ type: "sandbox_status", status: "stopped" });
    this.notifyLifecycleChange();
  }

  /** Owns an ordinary capture from admission through durable outcome classification. */
  async captureCheckpoint(
    generation: SandboxGeneration,
    reason: string,
    after: SandboxCheckpointFollowUp
  ): Promise<SandboxCheckpointOutcome> {
    if (this.checkpointOperationId || generation.sandboxId === null) return { outcome: "held" };
    const checkpointGeneration = { ...generation, sandboxId: generation.sandboxId };
    const now = this.now();
    let state = this.deps.store.read();
    if (state) {
      if (
        this.admissionDecision() !== "ready" ||
        !this.matches(state, generation) ||
        state.checkpointInFlight
      )
        return { outcome: "held" };
      if (state.drainAtMs !== null && now + CAPTURE_MS + MARGIN_MS > state.drainAtMs)
        return { outcome: "held" };
    } else {
      const row = this.deps.sandbox.getSandbox();
      if (
        !row ||
        row.modal_sandbox_id !== generation.sandboxId ||
        row.created_at !== generation.createdAt
      )
        return { outcome: "held" };
      state = legacyShutdownRecord(row, this.deps.provider.name);
    }

    const deadlineAtMs = Math.min(
      now + CAPTURE_MS,
      state.drainAtMs === null ? Number.POSITIVE_INFINITY : state.drainAtMs - MARGIN_MS
    );
    const op: CaptureOperation = {
      id: crypto.randomUUID(),
      kind: "checkpoint",
      reason,
      after,
      attempt: 1,
      deadlineAtMs,
      settleAtMs: deadlineAtMs + MARGIN_MS,
    };
    const id = op.id;
    this.deps.store.write({ ...state, checkpointInFlight: true, captureOp: op });
    this.checkpointOperationId = id;
    this.checkpointGeneration = checkpointGeneration;
    const row = this.deps.sandbox.getSandbox();
    const session = this.deps.session.getSession();
    if (!row?.modal_object_id || !session) {
      await this.endCheckpoint(id, false);
      return { outcome: "held" };
    }
    const previousStatus = row.status;
    const statusChanged =
      !isDeadSandboxStatus(previousStatus) &&
      this.deps.sandbox.transitionSandboxStatus(
        checkpointGeneration,
        previousStatus,
        "snapshotting"
      );
    if (statusChanged) this.broadcast({ type: "sandbox_status", status: "snapshotting" });
    try {
      // Settles the checkpoint if its answer is lost. An earlier pending alarm
      // keeps the single slot, so every alarm until then reasserts it.
      if (this.settles(op)) await this.deps.alarm.schedule(op.settleAtMs);
      const result = await this.captureSnapshot(
        row.modal_object_id,
        session.session_name || session.id,
        reason,
        deadlineAtMs
      );
      // Preserve a shutdown's concurrent drain claim while committing both
      // restore projections under the checkpoint's generation and operation fence.
      const saved = this.deps.session.transaction(() => {
        const current = this.deps.store.read();
        if (
          this.checkpointOperationId !== id ||
          !current ||
          !this.matches(current, checkpointGeneration) ||
          !this.ownsCheckpoint(current, id)
        )
          return null;
        if (
          !this.deps.sandbox.recordSandboxSnapshot(
            checkpointGeneration.sandboxId,
            result.imageId,
            row.runtime_version
          )
        )
          throw new Error("Snapshot generation was superseded");
        const receipt = {
          kind: "snapshot" as const,
          captureKind: "checkpoint" as const,
          artifactId: result.imageId,
          sourceObjectId: result.sourceObjectId,
          provider: this.deps.provider.name,
          savedAtMs: this.now(),
          runtimeVersion: row.runtime_version,
        };
        const next = { ...current, receipt, savedAtMs: receipt.savedAtMs };
        this.deps.store.write(next);
        return next;
      });
      if (!saved) {
        await this.endCheckpoint(id, true);
        return { outcome: "unknown" };
      }
      this.announce(saved);
      this.broadcast({ type: "snapshot_saved", imageId: result.imageId, reason });
      if (result.sourceStopped) {
        this.deps.sandbox.updateSandboxStatus("stopped");
        this.deps.retireAccess();
        this.broadcast({ type: "sandbox_status", status: "stopped" });
      } else if (
        statusChanged &&
        reason !== "heartbeat_timeout" &&
        this.deps.sandbox.transitionSandboxStatus(
          checkpointGeneration,
          "snapshotting",
          previousStatus
        )
      ) {
        this.broadcast({ type: "sandbox_status", status: previousStatus });
        if (previousStatus === "ready") this.broadcast({ type: "sandbox_access_changed" });
      }
      await this.endCheckpoint(id, false);
      return {
        outcome: "saved",
        imageId: result.imageId,
        sourceStopped: result.sourceStopped,
      };
    } catch (error) {
      if (error instanceof SandboxSnapshotNotDeliveredError)
        return this.endUndeliveredCheckpoint(id, op, error);
      await this.endCheckpoint(id, true);
      return { outcome: "unknown" };
    }
  }

  /**
   * A checkpoint whose request never reached the provider has no capture to
   * wait for. A routine one gives the runtime back at once with the real error
   * on the timeline. One that stops its source afterwards keeps the sandbox
   * held, as any failed save does, because nothing was saved to stop it for.
   */
  private async endUndeliveredCheckpoint(
    id: string,
    op: CaptureOperation,
    error: SandboxSnapshotNotDeliveredError
  ): Promise<SandboxCheckpointOutcome> {
    const outcome = { outcome: "failed" as const, error: undeliveredSaveError(error) };
    if (this.checkpointOperationId !== id) return outcome;
    if (this.settles(op)) {
      const released = this.releaseCheckpoint(op, {
        warning: undeliveredCheckpointWarning(error),
        key: "failed",
        log: "Sandbox checkpoint request was not delivered; released",
      });
      await this.endCheckpoint(id, false);
      if (released === "released") this.notifyLifecycleChange();
      return outcome;
    }
    await this.endCheckpoint(id, false, outcome.error);
    return outcome;
  }

  private ownsCheckpoint(state: ShutdownRecord, id: string): boolean {
    return (
      this.current(state) &&
      state.checkpointInFlight === true &&
      state.captureOp?.id === id &&
      !state.discarding &&
      !state.restoreInvoked &&
      ["running", "draining", "failed", "unknown"].includes(state.phase)
    );
  }

  /** `failure` ends the checkpoint as a failed save that the provider never received. */
  private async endCheckpoint(id: string, uncertain: boolean, failure?: string): Promise<void> {
    if (this.checkpointOperationId !== id) return;
    this.checkpointOperationId = null;
    const state = this.deps.store.read();
    const generation = this.checkpointGeneration;
    this.checkpointGeneration = null;
    if (
      !generation ||
      !state ||
      state.generation.sandboxId !== generation.sandboxId ||
      state.generation.createdAt !== generation.createdAt
    )
      return;
    if (!this.ownsCheckpoint(state, id)) return;
    if (failure !== undefined) {
      this.fail({ ...state, checkpointInFlight: false, captureOp: undefined }, "failed", failure);
      return;
    }
    if (uncertain) {
      const op = state.captureOp;
      if (this.settles(op)) {
        // The provider may still be capturing. Nothing may capture or stop
        // this source before the settle time, which then decides it.
        const uncertainOp = { ...op, uncertainAtMs: this.now() };
        this.deps.store.write({ ...state, captureOp: uncertainOp });
        this.logCapture("Sandbox checkpoint outcome unconfirmed", { op: uncertainOp });
        await this.deps.alarm.schedule(op.settleAtMs);
        return;
      }
      this.fail(
        { ...state, checkpointInFlight: false, captureOp: undefined },
        "unknown",
        UNCONFIRMED_CHECKPOINT_ERROR
      );
      return;
    }
    this.publish({ ...state, checkpointInFlight: false, captureOp: undefined });
    if (state.phase === "draining") this.kickAdvance();
    else this.notifyLifecycleChange();
  }

  /** Commit termination ownership before any teardown; emergency capture cannot prove quiescence. */
  async requestShutdown(
    reason: string,
    mode: "graceful" | "emergency" | "retire" = "graceful"
  ): Promise<"owned" | "held" | "unmanaged"> {
    const row = this.deps.sandbox.getSandbox();
    let state = this.deps.store.read();
    if (state && (!this.current(state) || !this.providerMatches(state))) return "held";
    // A checkpoint flag written before operations were recorded gets its
    // operation before the shutdown claims it, so the drain can hand it off.
    if (state?.phase === "running" && state.checkpointInFlight && this.openCheckpointOp(state))
      state = this.deps.store.read();
    if (!row?.modal_sandbox_id) return state ? "held" : "unmanaged";
    const emergency = mode === "emergency";
    const recovering = state?.restoreInvoked === true || state?.phase === "restoring";
    if (state && state.phase !== "running" && !(emergency && recovering)) return "held";
    if (!emergency && (!state || state.lifecyclePolicy === "legacy"))
      return state?.checkpointInFlight ? "held" : "unmanaged";
    if (emergency && state?.checkpointInFlight) return "held";
    if (emergency && !recovering && row.status !== "ready") return "unmanaged";
    if (state && mode === "retire") state = this.withoutEstimatedExpiry(state);
    // A graceful stop reserves the prompt-stop allowance; an emergency cannot
    // obtain runtime preparation and uses only the bounded capture/retire budget.
    const now = this.now();
    const end = emergency
      ? Math.min(state?.expiresAtMs ?? Infinity, now + CAPTURE_MS + RETIRE_MS + MARGIN_MS)
      : (state!.expiresAtMs ?? now + STOP_MS + CAPTURE_MS + RETIRE_MS + MARGIN_MS);
    const stopByMs = emergency ? now : Math.min(now + STOP_MS, end - RETIRE_MS - MARGIN_MS);
    const next: ShutdownRecord = {
      ...(state ?? legacyShutdownRecord(row, this.deps.provider.name)),
      providerObjectId: emergency ? row.modal_object_id : state!.providerObjectId,
      sourceRetired: emergency && !recovering ? false : state?.sourceRetired,
      phase: emergency ? (recovering ? "unknown" : "capturing") : "draining",
      error:
        emergency && recovering
          ? "The runtime failed during recovery; the provider startup outcome is unknown."
          : undefined,
      reason,
      // The shutdown owns a held-back fatal report from here.
      runtimeFailure: undefined,
      operationId: crypto.randomUUID(),
      stopByMs,
      captureByMs: Math.min(stopByMs + CAPTURE_MS, end - RETIRE_MS - MARGIN_MS),
      retireByMs: end - MARGIN_MS,
      continuationPaused: emergency || mode === "retire" || state?.continuationPaused,
    };
    const failure = this.deps.session.transaction(() => {
      const message = this.deps.messages.getProcessingMessage();
      if (message) {
        next.messageId = message.id;
        next.continuationPaused = true;
      }
      this.deps.store.write(next);
      if (emergency) this.deps.sandbox.updateSandboxStatus("stale");
      return message
        ? this.deps.failures.record(message.id, interruptionMessage(reason), now, "processing")
        : null;
    });
    this.announce(next);
    if (failure) this.deps.failures.deliver(failure);
    this.broadcast({ type: "processing_status", isProcessing: false });
    this.deps.background.submit(() => this.deps.reconcileStatusFromMessages(), {
      name: "sandbox.preservation_status",
    });
    if (emergency) {
      this.broadcast({ type: "sandbox_status", status: "stale" });
      this.deps.retireAccess();
      if (!recovering) await this.capture(next);
      return recovering ? "held" : "owned";
    }
    await this.advance();
    return "owned";
  }

  prepared(event: Extract<SandboxEvent, { type: "preservation_prepared" }>): void {
    const state = this.deps.store.read();
    if (
      !state ||
      !this.current(state) ||
      !this.matches(state, event.generation) ||
      state.operationId !== event.operationId ||
      state.phase !== "draining"
    )
      return;
    if (!event.executionStopped || this.now() > state.stopByMs!) {
      const detail = event.error ?? "execution_stop_late";
      this.deps.background.submit(() => this.captureUnconfirmed(state, detail), {
        name: "sandbox.preservation_advance",
      });
      return;
    }
    this.publish({ ...state, phase: "prepared" }); // Durable evidence before the critical-event ACK.
    this.kickAdvance();
  }

  /**
   * The runtime did not confirm that execution stopped, because it is
   * unresponsive or could not stop its work. Holding the session would
   * preserve nothing, so the source is captured without it. The capture
   * cannot prove quiescence, so queued work waits for the user.
   */
  private async captureUnconfirmed(state: ShutdownRecord, detail: string): Promise<void> {
    if (!this.owns(state)) return;
    if (state.checkpointInFlight) {
      // A live checkpoint re-drives the drain when it ends, and a routine one
      // is handed over at its settle time. Any other whose result was lost to
      // a restart may still be running at the provider, so no capture may
      // race it.
      if (this.settles(state.captureOp)) this.kickAdvance();
      else if (!this.checkpointOperationId)
        this.fail(state, "unknown", "An earlier checkpoint has an unknown result.");
      return;
    }
    this.deps.log?.warn("Runtime did not confirm shutdown; capturing without it", {
      event: "sandbox.preservation_unconfirmed",
      operation_id: state.operationId,
      reason: state.reason,
      detail,
    });
    this.fenceRuntime();
    await this.capture({ ...state, continuationPaused: true });
  }

  /** A capture without runtime cooperation first cuts the runtime off from new work. */
  private fenceRuntime(): void {
    const row = this.deps.sandbox.getSandbox();
    if (row && !isDeadSandboxStatus(row.status)) {
      this.deps.sandbox.updateSandboxStatus("stale");
      this.broadcast({ type: "sandbox_status", status: "stale" });
    }
    this.deps.retireAccess();
  }

  /** Runs before generic watchdogs, and reasserts the absolute deadline on every alarm. */
  async handleAlarm(allowCaptureRetry = true): Promise<"continue" | "hold_watchdogs"> {
    const state = this.normalizeInterruptedRestore();
    if (!state) return "continue";
    if (state.phase === "running") {
      if (state.checkpointInFlight && (await this.settleCheckpoint(state)) === "held")
        return "hold_watchdogs";
      // Re-read: settlement may have released the checkpoint after the drain
      // deadline, or left a due drain to claim it. Drain before anything wakes
      // queued work.
      const current = this.deps.store.read() ?? state;
      if (current.drainAtMs !== null) {
        if (this.now() >= current.drainAtMs)
          await this.requestShutdown("sandbox_lifetime_expiring");
        else await this.deps.alarm.schedule(current.drainAtMs);
      }
      return this.isHolding() ? "hold_watchdogs" : "continue";
    }
    if (state.phase === "saved")
      return this.continuationPaused(state) ? "hold_watchdogs" : "continue";
    if (state.phase === "failed" || state.phase === "unknown") {
      if (state.checkpointInFlight && this.settles(state.captureOp)) {
        await this.settleCheckpoint(state);
        return "hold_watchdogs";
      }
      if (this.activeOperation === null && this.canAutomaticallyRetryCapture(state)) {
        if (allowCaptureRetry && this.now() >= state.captureByMs!)
          await this.retryCapture(state, "alarm");
        else await this.deps.alarm.schedule(state.captureByMs!);
      }
      return "hold_watchdogs";
    }
    await this.advance();
    return "hold_watchdogs";
  }

  /**
   * Restores a checkpoint's settle alarm after a restart: the scheduler
   * rehydrates only its own deadlines, and a restart can fall between the
   * operation's write and its alarm. An operation already due is woken now
   * rather than waiting for an unrelated alarm.
   */
  async rearmCaptureSettlement(): Promise<void> {
    const state = this.deps.store.read();
    if (!state?.checkpointInFlight) return;
    if (state.phase === "failed" || state.phase === "unknown") {
      if (this.settles(state.captureOp))
        await this.deps.alarm.schedule(Math.max(this.now(), state.captureOp.settleAtMs));
      return;
    }
    if (state.phase !== "running" && state.phase !== "draining") return;
    const op = state.phase === "running" ? this.openCheckpointOp(state) : state.captureOp;
    if (!this.settles(op)) return;
    const decision = this.settlement(this.deps.store.read()!, op);
    if (decision.kind !== "wait") await this.deps.alarm.schedule(this.now());
    else if (decision.untilMs !== null) await this.deps.alarm.schedule(decision.untilMs);
  }

  /**
   * A fatal runtime report while a checkpoint holds exclusion cannot tear the
   * runtime down yet. It is persisted on the record, not the checkpoint, so it
   * survives a confirmed checkpoint and a restart: admission stays held and
   * settlement never hands the runtime back until a shutdown claims it.
   */
  recordRuntimeFailure(reason: string): void {
    const state = this.deps.store.read();
    if (
      !state?.checkpointInFlight ||
      (state.phase !== "running" && state.phase !== "draining") ||
      !this.current(state) ||
      state.runtimeFailure
    )
      return;
    this.deps.store.write({ ...state, runtimeFailure: { reason, atMs: this.now() } });
  }

  /** The held-back fatal report to act on now that no checkpoint holds teardown. */
  pendingRuntimeFailure(): string | null {
    const state = this.deps.store.read();
    return state?.phase === "running" &&
      state.runtimeFailure &&
      !state.checkpointInFlight &&
      this.current(state)
      ? state.runtimeFailure.reason
      : null;
  }

  /** Drops a replayed report the shutdown did not claim, such as one for a stopped row. */
  clearRuntimeFailure(): void {
    const state = this.deps.store.read();
    if (state?.runtimeFailure && state.phase === "running")
      this.deps.store.write({ ...state, runtimeFailure: undefined });
  }

  /** A routine checkpoint neither stops nor alters its source, so an unanswered one can be settled. */
  private settles(op: CaptureOperation | null | undefined): op is CaptureOperation {
    return (
      op?.after === "continue" && this.deps.provider.capabilities.snapshotRequiresShutdown !== true
    );
  }

  private settlement(state: ShutdownRecord, op: CaptureOperation): CheckpointSettlement {
    const row = this.deps.sandbox.getSandbox();
    return decideCheckpointSettlement({
      op,
      phase: state.phase === "draining" ? "draining" : "running",
      owned: this.checkpointOperationId === op.id,
      now: this.now(),
      drainAtMs: state.drainAtMs,
      runtimeFailed: state.runtimeFailure !== undefined,
      row: row && { status: row.status, lastHeartbeat: row.last_heartbeat },
      heartbeat: DEFAULT_HEARTBEAT_CONFIG,
    });
  }

  /**
   * The settleable operation behind a running checkpoint's flag. A flag
   * written before operations were recorded gets one, persisted once so a
   * later restart cannot extend it. Only a routine checkpoint moves a live row
   * to `snapshotting`; watchdog checkpoints stop their row first.
   */
  private openCheckpointOp(state: ShutdownRecord): CaptureOperation | null {
    if (state.captureOp) return this.settles(state.captureOp) ? state.captureOp : null;
    if (
      state.phase !== "running" ||
      this.checkpointOperationId !== null ||
      !this.current(state) ||
      this.deps.sandbox.getSandbox()?.status !== "snapshotting"
    )
      return null;
    // The lost request started before this instance, so it ended by this deadline.
    const deadlineAtMs = this.constructedAtMs + CAPTURE_MS;
    const op: CaptureOperation = {
      id: crypto.randomUUID(),
      kind: "checkpoint",
      reason: "unrecorded",
      after: "continue",
      attempt: 1,
      deadlineAtMs,
      settleAtMs: deadlineAtMs + MARGIN_MS,
    };
    if (!this.settles(op)) return null;
    this.deps.store.write({ ...state, captureOp: op });
    return op;
  }

  /**
   * Settles checkpoint exclusion without releasing a failed session. `continue` lets
   * the alarm drain and run the watchdogs: the checkpoint was released, or a
   * due drain claims it first.
   */
  private async settleCheckpoint(state: ShutdownRecord): Promise<"continue" | "held"> {
    const owned = this.checkpointOperationId !== null;
    const op = owned ? state.captureOp : this.openCheckpointOp(state);
    if (!this.settles(op)) {
      // An owned checkpoint's end decides it; any other keeps the existing hold.
      if (owned) return "continue";
      this.fail(state, "unknown", LOST_CHECKPOINT_ERROR);
      return "held";
    }
    const current = this.deps.store.read()!;
    // Whatever replaced the generation or claimed recovery owns the record now.
    if (!this.current(current) || current.restoreInvoked || current.discarding) return "held";
    if (!this.providerMatches(current)) return "held";
    if (current.phase === "failed" || current.phase === "unknown") {
      // Settlement may unlock explicit recovery, but must not resume a failed runtime.
      if (this.now() < op.settleAtMs) await this.deps.alarm.schedule(op.settleAtMs);
      else if (!owned)
        this.publish({ ...current, checkpointInFlight: false, captureOp: undefined });
      return "held";
    }
    const decision = this.settlement(current, op);
    switch (decision.kind) {
      case "wait":
        // Reasserted on every pass: an earlier alarm may have consumed the slot.
        if (decision.untilMs !== null) await this.deps.alarm.schedule(decision.untilMs);
        return "held";
      case "drain":
        return "continue";
      case "defer": {
        const deferred = { ...op, deferredUntilMs: decision.untilMs };
        this.deps.store.write({ ...current, captureOp: deferred });
        this.logCapture("Sandbox checkpoint settlement deferred", {
          op: deferred,
          decision: "defer",
        });
        await this.deps.alarm.schedule(decision.untilMs);
        return "held";
      }
      case "release": {
        const released = this.releaseCheckpoint(op);
        if (released === "released") return "continue";
        if (released === "superseded") return "held";
        break;
      }
      case "hold":
      case "handoff":
        break;
    }
    this.logCapture("Sandbox checkpoint held", { op, decision: "hold" });
    const lost = op.uncertainAtMs === undefined;
    this.fail(
      { ...current, captureOp: undefined, checkpointInFlight: lost },
      "unknown",
      lost ? LOST_CHECKPOINT_ERROR : UNCONFIRMED_CHECKPOINT_ERROR
    );
    return "held";
  }

  /**
   * Hands the runtime back to the session in one transaction with the
   * timeline warning that reports it, so the warning cannot be lost after the
   * release commits. The caller drains, and the alarm handler wakes queued
   * work afterwards.
   */
  private releaseCheckpoint(
    op: CaptureOperation,
    notice: { warning: string; key: string; log: string } = {
      warning: RELEASED_CHECKPOINT_WARNING,
      key: "released",
      log: "Unconfirmed sandbox checkpoint released",
    }
  ): "released" | "superseded" | "not_releasable" {
    const now = this.now();
    const result = this.deps.session.transaction(() => {
      const state = this.deps.store.read();
      if (
        !state ||
        state.phase !== "running" ||
        !state.checkpointInFlight ||
        state.captureOp?.id !== op.id ||
        state.captureOp.attempt !== op.attempt ||
        !this.current(state)
      )
        return { outcome: "superseded" as const };
      const row = this.deps.sandbox.getSandbox()!;
      const rowChanged = row.status === "snapshotting";
      if (rowChanged) {
        if (!this.deps.sandbox.transitionSandboxStatus(state.generation, "snapshotting", "ready"))
          return { outcome: "superseded" as const };
      } else if (row.status !== "ready") return { outcome: "not_releasable" as const };
      const released: ShutdownRecord = {
        ...state,
        checkpointInFlight: false,
        captureOp: undefined,
        error: undefined,
      };
      this.deps.store.write(released);
      this.deps.sandbox.updateSandboxLastActivity(now);
      const warning = persistSessionWarning(
        this.deps.events,
        notice.warning,
        `capture:${op.id}:${notice.key}`,
        now
      );
      return { outcome: "released" as const, released, rowChanged, warning };
    });
    if (result.outcome !== "released") return result.outcome;
    this.logCapture(notice.log, { op, decision: "release" });
    this.announce(result.released);
    if (result.rowChanged) {
      this.broadcast({ type: "sandbox_status", status: "ready" });
      this.broadcast({ type: "sandbox_access_changed" });
    }
    if (result.warning) this.broadcast({ type: "sandbox_event", event: result.warning });
    return "released";
  }

  private logCapture(message: string, fields: { op: CaptureOperation; decision?: string }): void {
    const row = this.deps.sandbox.getSandbox();
    const { op, decision } = fields;
    this.deps.log?.warn(message, {
      event: decision ? "sandbox.capture_settled" : "sandbox.capture_unconfirmed",
      decision,
      op_id: op.id,
      after: op.after,
      reason: op.reason,
      attempt: op.attempt,
      settle_at_ms: op.settleAtMs,
      door: op.uncertainAtMs === undefined ? "restart" : "provider",
      provider: this.deps.provider.name,
      sandbox_id: row?.modal_sandbox_id ?? null,
      heartbeat_age_ms: row?.last_heartbeat == null ? null : this.now() - row.last_heartbeat,
    });
  }

  private async advance(): Promise<void> {
    let state = this.deps.store.read();
    if (!state || !this.current(state) || !state.operationId) return;
    if (!this.providerMatches(state)) return;
    if (state.phase === "draining") {
      const op = state.checkpointInFlight ? state.captureOp : undefined;
      if (this.settles(op)) {
        // A routine checkpoint this shutdown claimed may still be capturing
        // until its settle time, so neither preparation nor an unconfirmed
        // capture may start before then. The shutdown capture replaces it.
        const decision = this.settlement(state, op);
        if (decision.kind === "wait") {
          if (decision.untilMs !== null) await this.deps.alarm.schedule(decision.untilMs);
          return;
        }
        const now = this.now();
        state = {
          ...state,
          checkpointInFlight: false,
          captureOp: undefined,
          // Past the stop deadline the capture starts now: it gets a full
          // window, not what remains after waiting for the settle time.
          ...(now >= state.stopByMs! ? this.emergencyWindow(state, now) : {}),
        };
        this.deps.store.write(state);
        this.logCapture("Unconfirmed sandbox checkpoint handed to shutdown", {
          op,
          decision: "handoff",
        });
      }
      if (this.now() >= state.stopByMs!) {
        await this.captureUnconfirmed(state, "stop_deadline_exceeded");
        return;
      }
      await this.deps.alarm.schedule(state.stopByMs!);
      if (state.checkpointInFlight) {
        if (!this.checkpointOperationId)
          this.fail(state, "unknown", "An earlier checkpoint has an unknown result.");
        return;
      }
      if (!state.generationReady || state.protocolVersion !== 1) return;
      const socket = this.deps.sockets.getSandboxSocket();
      if (socket)
        this.deps.sockets.send(socket, {
          type: "prepare_preservation",
          operationId: state.operationId,
          generation: state.generation,
          messageId: state.messageId,
          stopByMs: state.stopByMs!,
        });
      return;
    }
    if (state.phase === "capturing") {
      if (this.activeOperation !== state.operationId)
        await this.scheduleCaptureRetry(
          this.fail(
            state,
            "unknown",
            "The save was interrupted by a control-plane restart; its result is unknown.",
            true
          )
        );
      return;
    }
    if (state.phase === "prepared") await this.capture(state);
    else if (state.phase === "retiring") await this.retire(state);
  }

  private normalizeInterruptedRestore(): ShutdownRecord | null {
    const state = this.deps.store.read();
    if (
      (state?.phase !== "restoring" && state?.phase !== "running") ||
      !state.restoreInvoked ||
      (this.activeRestoreGeneration && this.matches(state, this.activeRestoreGeneration)) ||
      !this.current(state)
    )
      return state;
    const row = this.deps.sandbox.getSandbox();
    const unknown: ShutdownRecord = {
      ...state,
      phase: "unknown",
      providerObjectId: row?.modal_object_id ?? state.providerObjectId,
      error:
        "Saved sandbox restore was interrupted after provider invocation; its outcome is unknown.",
    };
    this.publish(unknown);
    return unknown;
  }

  private async capture(state: ShutdownRecord): Promise<void> {
    const { provider } = this.deps;
    if (!state.providerObjectId || this.now() >= state.captureByMs!) {
      await this.scheduleCaptureRetry(
        this.fail(state, "failed", "No time or provider handle remained to save the sandbox.", true)
      );
      return;
    }
    this.activeOperation = state.operationId!;
    const capturing = { ...state, phase: "capturing" as const };
    this.publish(capturing);
    await this.deps.alarm.schedule(state.captureByMs!);
    let failed: ShutdownRecord | undefined;
    try {
      const retained = this.isStopTheSave();
      const session = this.deps.session.getSession()!;
      const common = {
        providerObjectId: state.providerObjectId,
        sessionId: session.session_name || session.id,
        reason: state.reason!,
        deadlineAtMs: state.captureByMs!,
      };
      let artifactId = state.providerObjectId;
      let sourceStopped = retained;
      let stopConfirmed = true;
      let sourceObjectId: string | undefined;
      if (retained) {
        if (!provider.stopSandbox) throw new Error("Provider cannot preserve-stop this sandbox");
        const result = await this.bounded(state.captureByMs!, (signal) =>
          provider.stopSandbox!({ ...common, intent: "preserve", signal })
        );
        if (!result.success)
          throw new Error(result.error ?? "Provider did not confirm graceful shutdown");
        stopConfirmed = result.stopPending !== true;
      } else {
        const result = await this.captureSnapshot(
          state.providerObjectId,
          common.sessionId,
          state.reason!,
          state.captureByMs!
        );
        artifactId = result.imageId;
        sourceStopped = result.sourceStopped;
        sourceObjectId = result.sourceObjectId;
      }
      if (!this.owns(capturing)) return;
      const retiring = this.commitCaptureReceipt(
        capturing,
        artifactId,
        retained ? "retained" : "snapshot",
        sourceObjectId
      );
      if (sourceStopped) this.finish(retiring, stopConfirmed && !this.isHandleStale(retiring));
      else await this.retire(retiring);
    } catch (error) {
      if (this.owns(capturing)) {
        if (error instanceof SandboxSnapshotNotDeliveredError)
          failed = this.fail(capturing, "failed", undeliveredSaveError(error), true);
        else
          failed = this.fail(
            capturing,
            "unknown",
            error instanceof ShutdownDeadlineError
              ? "The save did not finish before its deadline; its result is unknown."
              : "The provider did not confirm the save. The previous recovery point is unchanged.",
            true
          );
      }
    } finally {
      this.activeOperation = null;
      // Re-arm after releasing ownership: an overdue alarm may be delivered immediately.
      if (failed) await this.scheduleCaptureRetry(failed);
    }
  }

  private commitCaptureReceipt(
    state: ShutdownRecord,
    artifactId: string,
    kind: "retained" | "snapshot",
    sourceObjectId?: string
  ): ShutdownRecord {
    const receipt = {
      kind,
      captureKind: "shutdown" as const,
      artifactId,
      ...(sourceObjectId ? { sourceObjectId } : {}),
      provider: this.deps.provider.name,
      savedAtMs: this.now(),
      runtimeVersion: this.deps.sandbox.getSandbox()?.runtime_version ?? null,
    };
    const retiring: ShutdownRecord = {
      ...this.withStoredPause(state),
      phase: "retiring",
      error: undefined,
      receipt,
      savedAtMs: receipt.savedAtMs,
    };
    // Receipt and legacy projection describe the same capture. Either both
    // commit for this generation or neither may authorize source retirement.
    this.deps.session.transaction(() => {
      if (!this.owns(state)) throw new Error("Snapshot generation was superseded");
      if (
        kind === "snapshot" &&
        !this.deps.sandbox.recordSandboxSnapshot(
          state.generation.sandboxId,
          artifactId,
          receipt.runtimeVersion
        )
      )
        throw new Error("Snapshot generation was superseded");
      this.deps.store.write(retiring);
    });
    this.announce(retiring);
    return retiring;
  }

  private async retire(state: ShutdownRecord): Promise<void> {
    if (this.retiringOperation === state.operationId) return;
    if (!state.receipt || !state.providerObjectId) return;
    if (this.now() >= state.retireByMs!) {
      this.fail(state, "unknown", "Recovery point saved, but source retirement was not confirmed.");
      return;
    }
    this.retiringOperation = state.operationId!;
    try {
      await this.deps.alarm.schedule(Math.min(state.retireByMs!, this.now() + RETIRE_MS));
      // A receipt carried from an earlier generation names that generation's
      // source; the one to stop is the source this generation is running.
      const stopConfirmed = await this.stopSource(
        state,
        this.receiptCoversSource(state)
          ? (state.receipt.sourceObjectId ?? state.providerObjectId)
          : state.providerObjectId,
        state.reason!,
        state.receipt.kind === "snapshot" ? "destroy" : "preserve",
        state.retireByMs!
      );
      if (this.owns(state)) this.finish(state, stopConfirmed && !this.isHandleStale(state));
    } catch {
      if (this.owns(state))
        this.fail(
          state,
          "unknown",
          "A recovery point is saved, but source retirement could not be confirmed."
        );
    } finally {
      this.retiringOperation = null;
    }
  }

  private finish(state: ShutdownRecord, stopConfirmed: boolean): void {
    this.recordStopped({
      ...this.withStoredPause(state),
      phase: "saved",
      // Kept only for a handle that may name another source, which stays unusable as evidence.
      restoreInvoked: this.isHandleStale(state) || undefined,
      sourceRetired: true,
      stopConfirmed,
    });
    this.notifyLifecycleChange();
  }

  private recordStopped(state: ShutdownRecord): void {
    this.deps.sandbox.updateSandboxStatus("stopped");
    this.deps.retireAccess();
    this.publish(state);
    this.broadcast({ type: "sandbox_status", status: "stopped" });
  }

  /** Keeps a pause requested while the provider call behind `state` was in flight. */
  private withStoredPause(state: ShutdownRecord): ShutdownRecord {
    return this.deps.store.read()?.continuationPaused
      ? { ...state, continuationPaused: true }
      : state;
  }

  private fail(
    state: ShutdownRecord,
    phase: "failed" | "unknown",
    error: string,
    captureFailure = false
  ): ShutdownRecord {
    const failed: ShutdownRecord = {
      ...this.withStoredPause(state),
      phase,
      error,
      captureFailure,
    };
    this.publish(failed);
    this.broadcast({
      type: "sandbox_warning",
      message: `${phase === "failed" ? "Sandbox save failed" : "Sandbox save could not be confirmed"}: ${error}`,
    });
    return failed;
  }

  /**
   * Stops one source, bounded by the caller's deadline. Throws unless the
   * provider accepted the stop, and answers whether it also finished.
   */
  private async stopSource(
    state: ShutdownRecord,
    providerObjectId: string,
    reason: string,
    intent: "destroy" | "preserve",
    retireByMs: number
  ): Promise<boolean> {
    if (!this.deps.provider.stopSandbox)
      throw new Error("Provider cannot confirm source retirement");
    const session = this.deps.session.getSession()!;
    const deadlineAtMs = Math.min(retireByMs, this.now() + RETIRE_MS);
    const result = await this.bounded(deadlineAtMs, (signal) =>
      this.deps.provider.stopSandbox!({
        providerObjectId,
        sessionId: session.session_name || session.id,
        reason,
        intent,
        deadlineAtMs,
        signal,
        generationCreatedAtMs: state.generation.createdAt,
      })
    );
    if (!result.success) throw new Error(result.error ?? "Source retirement failed");
    return result.stopPending !== true;
  }

  private owns(state: ShutdownRecord): boolean {
    const current = this.deps.store.read();
    return (
      this.current(state) &&
      current !== null &&
      current.operationId === state.operationId &&
      current.phase === state.phase
    );
  }

  private matches(state: ShutdownRecord, generation: SandboxGeneration): boolean {
    return (
      state.generation.sandboxId === generation.sandboxId &&
      state.generation.createdAt === generation.createdAt
    );
  }

  private providerMatches(state: ShutdownRecord): boolean {
    if (!state.provider || state.provider === this.deps.provider.name) return true;
    if (state.phase !== "unknown")
      this.fail(
        state,
        "unknown",
        "The sandbox provider changed; its existing source cannot be preserved through a different provider."
      );
    return false;
  }

  /** Old interrupted records lacked the explicit flag but retained the message marker. */
  private continuationPaused(state: ShutdownRecord): boolean {
    return state.continuationPaused ?? state.messageId !== undefined;
  }

  private notifyLifecycleChange(): void {
    this.deps.background.submit(() => this.deps.onLifecycleChange(), {
      name: "sandbox.lifecycle_change",
    });
  }

  private kickAdvance(): void {
    this.deps.background.submit(() => this.advance(), { name: "sandbox.preservation_advance" });
  }

  private async bounded<T>(
    deadline: number,
    operation: (signal: AbortSignal) => Promise<T>
  ): Promise<T> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          controller.abort();
          reject(
            new ShutdownDeadlineError(
              "Provider graceful shutdown deadline exceeded; result unknown"
            )
          );
        },
        Math.max(0, deadline - this.now())
      );
    });
    try {
      return await Promise.race([operation(controller.signal), timeout]);
    } finally {
      clearTimeout(timer!);
    }
  }

  /** Shared snapshot invocation and conservative classification for checkpoint and shutdown. */
  private async captureSnapshot(
    providerObjectId: string,
    sessionId: string,
    reason: string,
    deadlineAtMs: number
  ): Promise<{ imageId: string; sourceStopped: boolean; sourceObjectId?: string }> {
    if (!this.deps.provider.takeSnapshot) throw new Error("Provider has no snapshot operation");
    const result = await this.bounded(deadlineAtMs, (signal) =>
      this.deps.provider.takeSnapshot!({
        providerObjectId,
        sessionId,
        reason,
        deadlineAtMs,
        signal,
      })
    );
    if (!result.success || !result.imageId)
      throw new Error(result.error ?? "Provider snapshot result is unknown");
    return {
      imageId: result.imageId,
      sourceStopped: result.sourceStopped === true,
      sourceObjectId: result.sourceObjectId,
    };
  }
}
