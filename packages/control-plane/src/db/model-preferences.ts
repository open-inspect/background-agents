import {
  applyModelPreferenceChanges,
  isValidModel,
  normalizeModelId,
  type ModelPreferenceChange,
  type ValidModel,
} from "@open-inspect/shared/models";
import type { SqlDatabase } from "./sql-database";
import { ENABLED_MODELS_SETTING } from "./workspace-setting-definitions";
import { WorkspaceSettingsStore } from "./workspace-settings-store";

const MAX_MODEL_PREFERENCE_WRITE_ATTEMPTS = 3;

export class ModelPreferencesValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ModelPreferencesValidationError";
  }
}

export class ModelPreferencesConflictError extends Error {
  constructor() {
    super("Model preferences changed too frequently; retry the update");
    this.name = "ModelPreferencesConflictError";
  }
}

export interface ModelPreferencesSnapshot {
  enabledModels: ValidModel[];
  revision: number;
}

export class ModelPreferencesStore {
  private readonly settings: WorkspaceSettingsStore;

  constructor(db: SqlDatabase) {
    this.settings = new WorkspaceSettingsStore(db);
  }

  async getSnapshot(): Promise<ModelPreferencesSnapshot> {
    const { value, version } = await this.settings.get(ENABLED_MODELS_SETTING);
    return { enabledModels: value, revision: version };
  }

  async getEnabledModels(): Promise<ValidModel[]> {
    return (await this.getSnapshot()).enabledModels;
  }

  /** Apply set-membership changes with compare-and-swap retries across concurrent writers. */
  async applyChanges(
    changes: readonly ModelPreferenceChange[],
    actorUserId: string | null = null
  ): Promise<ModelPreferencesSnapshot> {
    this.validateChanges(changes);

    for (let attempt = 0; attempt < MAX_MODEL_PREFERENCE_WRITE_ATTEMPTS; attempt += 1) {
      const current = await this.getSnapshot();
      const next = applyModelPreferenceChanges(current.enabledModels, changes);
      if (next.length === 0) {
        throw new ModelPreferencesValidationError("At least one model must be enabled");
      }

      const { status, setting } = await this.settings.put(ENABLED_MODELS_SETTING, {
        value: next,
        expectedVersion: current.revision,
        actorUserId,
        now: Date.now(),
      });
      if (status === "applied") {
        return { enabledModels: setting.value, revision: setting.version };
      }
    }

    throw new ModelPreferencesConflictError();
  }

  private validateChanges(changes: readonly ModelPreferenceChange[]): void {
    if (changes.length === 0) {
      throw new ModelPreferencesValidationError("At least one model preference change is required");
    }

    const seen = new Set<string>();
    for (const change of changes) {
      if (!isValidModel(change.modelId) || normalizeModelId(change.modelId) !== change.modelId) {
        throw new ModelPreferencesValidationError(`Invalid canonical model ID: ${change.modelId}`);
      }
      if (seen.has(change.modelId)) {
        throw new ModelPreferencesValidationError(`Duplicate model preference: ${change.modelId}`);
      }
      seen.add(change.modelId);
    }
  }
}

/** Resolve the currently enabled catalog, using defaults only when no usable preferences exist. */
export async function getEffectiveEnabledModels(db: SqlDatabase): Promise<ValidModel[]> {
  return new ModelPreferencesStore(db).getEnabledModels();
}
