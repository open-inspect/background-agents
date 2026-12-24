import { z } from "zod";
import type { SqlDatabase, SqlStatement } from "./sql-database";

/** What a stored value applies to. */
export type SettingScope = "workspace" | "repo" | "environment" | "team" | "user";

/** One thing a setting can be saved for. Only the workspace needs no ID. */
export type SettingTarget =
  | { readonly scope: "workspace" }
  | { readonly scope: Exclude<SettingScope, "workspace">; readonly id: string };

export const WORKSPACE_TARGET: SettingTarget = { scope: "workspace" };

/**
 * One setting: where it lives in `settings`, the shape of its JSON value, the value
 * that applies while nothing has been saved, and the scopes it may be saved at.
 */
export interface SettingDefinition<T> {
  readonly category: string;
  readonly key: string;
  /** What may be written: strict, so a caller's mistake is rejected rather than dropped. */
  readonly schema: z.ZodType<T>;
  /**
   * How a stored value is read, when it must tolerate what `schema` rejects, such as an entry
   * retired since it was saved. Defaults to `schema`.
   */
  readonly storedSchema?: z.ZodType<T>;
  /** A stored value that is not JSON reads as the default, so the next save can replace it. */
  readonly unreadableReadsAsDefault?: boolean;
  /**
   * The row must exist: a migration seeds it, a read without it throws, and no write recreates
   * it. For settings whose default would lift restrictions if the row were lost.
   */
  readonly required?: boolean;
  /** Called per read, so callers never share a mutable default. */
  readonly defaultValue: () => T;
  /** Defaults to the workspace alone, so a workspace rule cannot be overridden by accident. */
  readonly scopes?: readonly SettingScope[];
}

/** Fails at definition time, rather than on first read, if the default breaks its own schema. */
export function defineSetting<T>(definition: SettingDefinition<T>): SettingDefinition<T> {
  definition.schema.parse(definition.defaultValue());
  return definition;
}

/** The value type a definition describes. */
export type SettingValue<D> = D extends SettingDefinition<infer T> ? T : never;

export interface Setting<T> {
  value: T;
  /** The stored document exactly as written, for preimage fences; null while the default applies. */
  valueJson: string | null;
  /** 0 while the default applies (or for a seeded row never edited), otherwise the row version. */
  version: number;
  updatedAt: number | null;
  updatedByUserId: string | null;
}

const storedRowSchema = z.object({
  value_json: z.string(),
  version: z.number().int().nonnegative().safe(),
  updated_at: z.number().int().nonnegative().safe(),
  updated_by_user_id_snapshot: z.string().min(1).nullable(),
});

function readStoredValue<T>(definition: SettingDefinition<T>, valueJson: string): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(valueJson);
  } catch (error) {
    if (definition.unreadableReadsAsDefault) return definition.defaultValue();
    throw error;
  }
  return (definition.storedSchema ?? definition.schema).parse(parsed);
}

/**
 * A missing row is the setting's default; a present row that does not parse throws, so callers
 * fail closed rather than quietly reverting to the default.
 */
export function parseSetting<T>(definition: SettingDefinition<T>, row: unknown): Setting<T> {
  const name = `${definition.category}/${definition.key}`;
  if (row === null || row === undefined) {
    if (definition.required) throw new Error(`Setting ${name} is missing`);
    return {
      value: definition.defaultValue(),
      valueJson: null,
      version: 0,
      updatedAt: null,
      updatedByUserId: null,
    };
  }
  const stored = storedRowSchema.parse(row);
  if (stored.version === 0 && !definition.required) {
    throw new Error(`Setting ${name} has no version`);
  }
  return {
    value: readStoredValue(definition, stored.value_json),
    valueJson: stored.value_json,
    version: stored.version,
    updatedAt: stored.updated_at,
    updatedByUserId: stored.updated_by_user_id_snapshot,
  };
}

/** A SQL boolean expression and the values bound to its placeholders, in order. */
export interface SqlCondition {
  sql: string;
  params: unknown[];
}

/**
 * The condition that names one setting's row. Throws for a scope the definition does not allow.
 * Repository IDs (`owner/name`) are matched without regard to case.
 */
export function settingRow(
  definition: SettingDefinition<unknown>,
  target: SettingTarget = WORKSPACE_TARGET
): SqlCondition {
  if (!(definition.scopes ?? ["workspace"]).includes(target.scope)) {
    throw new Error(
      `Setting ${definition.category}/${definition.key} cannot be saved at ${target.scope} scope`
    );
  }
  let scopeId = "";
  if (target.scope !== "workspace") {
    if (!target.id) throw new Error(`A ${target.scope} setting needs an ID`);
    scopeId = target.scope === "repo" ? target.id.toLowerCase() : target.id;
  }
  return {
    sql: "scope_type = ? AND scope_id = ? AND setting_category = ? AND key = ?",
    params: [target.scope, scopeId, definition.category, definition.key],
  };
}

/** The SQL that reads a setting's row; pair it with `parseSetting`. */
export function selectSetting(
  db: SqlDatabase,
  definition: SettingDefinition<unknown>,
  target?: SettingTarget
): SqlStatement {
  const row = settingRow(definition, target);
  return db
    .prepare(
      `SELECT value_json, version, updated_at, updated_by_user_id_snapshot
       FROM settings WHERE ${row.sql}`
    )
    .bind(...row.params);
}

/** True when the stored row is exactly `setting`, or when there is no row and `setting` is the default. */
export function settingIsUnchanged(
  definition: SettingDefinition<unknown>,
  setting: Setting<unknown>,
  target?: SettingTarget
): SqlCondition {
  const row = settingRow(definition, target);
  if (setting.valueJson === null) {
    return {
      sql: `NOT EXISTS (SELECT 1 FROM settings WHERE ${row.sql})`,
      params: row.params,
    };
  }
  return {
    sql: `EXISTS (SELECT 1 FROM settings
      WHERE ${row.sql} AND version = ? AND value_json = ?
        AND updated_at = ? AND updated_by_user_id_snapshot IS NOT DISTINCT FROM ?)`,
    params: [
      ...row.params,
      setting.version,
      setting.valueJson,
      setting.updatedAt,
      setting.updatedByUserId,
    ],
  };
}

/** The stored JSON of the row, or NULL when it is absent. */
export function currentSettingValue(
  definition: SettingDefinition<unknown>,
  target?: SettingTarget
): SqlCondition {
  const row = settingRow(definition, target);
  return { sql: `(SELECT value_json FROM settings WHERE ${row.sql})`, params: row.params };
}

/**
 * Version of the stored row, or 0 when it is absent. NULL, which matches no version, when a
 * required row is absent.
 */
export function currentSettingVersion(
  definition: SettingDefinition<unknown>,
  target?: SettingTarget
): SqlCondition {
  const row = settingRow(definition, target);
  const version = `(SELECT version FROM settings WHERE ${row.sql})`;
  return {
    sql: definition.required ? version : `COALESCE(${version}, 0)`,
    params: row.params,
  };
}

/**
 * Inserts the setting, or replaces its value and advances its version by one, but only while the
 * stored version is `expectedVersion` (0 meaning no row) and `guard`, when given, holds. Changes
 * nothing otherwise. Callers that must write an audit record in the same transaction pass a guard
 * that checks it and run this inside the same `batch`.
 */
export function upsertSetting(
  db: SqlDatabase,
  definition: SettingDefinition<unknown>,
  input: {
    target?: SettingTarget;
    valueJson: string;
    /** Omit to write whatever is stored (last write wins). */
    expectedVersion?: number;
    actorUserId: string | null;
    now: number;
    guard?: SqlCondition;
  }
): SqlStatement {
  const guard = input.guard ?? { sql: "1 = 1", params: [] };
  const version =
    input.expectedVersion === undefined
      ? undefined
      : currentSettingVersion(definition, input.target);
  return db
    .prepare(
      `INSERT INTO settings
         (scope_type, scope_id, setting_category, key, value_json, version, created_at, updated_at,
          updated_by_user_id_snapshot)
       SELECT ?, ?, ?, ?, ?, 1, ?, ?, ?
       WHERE (${guard.sql})${version ? ` AND ${version.sql} = ?` : ""}
       ON CONFLICT (scope_type, scope_id, setting_category, key) DO UPDATE SET
         value_json = excluded.value_json,
         version = settings.version + 1,
         updated_at = excluded.updated_at,
         updated_by_user_id_snapshot = excluded.updated_by_user_id_snapshot${
           version ? "\n       WHERE settings.version = ?" : ""
         }`
    )
    .bind(
      ...settingRow(definition, input.target).params,
      input.valueJson,
      input.now,
      input.now,
      input.actorUserId,
      ...guard.params,
      ...(version ? [...version.params, input.expectedVersion, input.expectedVersion] : [])
    );
}

/**
 * Removes every setting saved for one repository, environment, team, or user. Whatever deletes
 * that thing runs this in the same batch, since `scope_id` has no foreign key.
 */
export function deleteScopeSettings(
  db: SqlDatabase,
  target: Exclude<SettingTarget, { scope: "workspace" }>
): SqlStatement {
  return db
    .prepare("DELETE FROM settings WHERE scope_type = ? AND scope_id = ?")
    .bind(target.scope, target.id);
}

/**
 * Reads and writes workspace settings. Reading takes the definition, so a setting nobody has
 * saved comes back as its implicit default rather than as an absence the caller must handle.
 *
 * A read names one target and does not fall back to a wider scope. `version` 0 says nothing is
 * saved there, so a caller that layers scopes can tell and read the next one.
 */
export class SettingsStore {
  constructor(private readonly db: SqlDatabase) {}

  async get<T>(definition: SettingDefinition<T>, target?: SettingTarget): Promise<Setting<T>> {
    return parseSetting(definition, await selectSetting(this.db, definition, target).first());
  }

  /** Compare-and-set on the version the caller read; `conflict` leaves the stored value alone. */
  async put<T>(
    definition: SettingDefinition<T>,
    input: {
      target?: SettingTarget;
      value: T;
      expectedVersion: number;
      actorUserId: string | null;
      now: number;
    }
  ): Promise<{ status: "applied" | "conflict"; setting: Setting<T> }> {
    const valueJson = JSON.stringify(definition.schema.parse(input.value));
    const [write, read] = await this.db.batch([
      upsertSetting(this.db, definition, {
        target: input.target,
        valueJson,
        expectedVersion: input.expectedVersion,
        actorUserId: input.actorUserId,
        now: input.now,
      }),
      selectSetting(this.db, definition, input.target),
    ]);
    return {
      status: write!.meta.changes > 0 ? "applied" : "conflict",
      setting: parseSetting(definition, read!.results[0]),
    };
  }

  /** Save whatever is stored now, for settings where the last write wins. */
  async set<T>(
    definition: SettingDefinition<T>,
    input: { target?: SettingTarget; value: T; actorUserId: string | null; now: number }
  ): Promise<void> {
    await upsertSetting(this.db, definition, {
      target: input.target,
      valueJson: JSON.stringify(definition.schema.parse(input.value)),
      actorUserId: input.actorUserId,
      now: input.now,
    }).run();
  }

  /** Return a setting to its default. */
  async delete(definition: SettingDefinition<unknown>, target?: SettingTarget): Promise<void> {
    if (definition.required) {
      throw new Error(`Setting ${definition.category}/${definition.key} cannot be deleted`);
    }
    const row = settingRow(definition, target);
    await this.db
      .prepare(`DELETE FROM settings WHERE ${row.sql}`)
      .bind(...row.params)
      .run();
  }

  /** Every target of one scope that has the setting saved. */
  async list<T>(
    definition: SettingDefinition<T>,
    scope: Exclude<SettingScope, "workspace">
  ): Promise<Array<{ scopeId: string; setting: Setting<T> }>> {
    const { results } = await this.db
      .prepare(
        `SELECT scope_id, value_json, version, updated_at, updated_by_user_id_snapshot
         FROM settings WHERE scope_type = ? AND setting_category = ? AND key = ?
         ORDER BY scope_id`
      )
      .bind(scope, definition.category, definition.key)
      .all<{ scope_id: string }>();
    return results.map((row) => ({
      scopeId: row.scope_id,
      setting: parseSetting(definition, row),
    }));
  }
}
