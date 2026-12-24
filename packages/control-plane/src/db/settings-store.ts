import { z } from "zod";
import type { SqlDatabase, SqlStatement } from "./sql-database";
import { sql, type SqlFragment } from "./sql-fragment";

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
  /** For a setting whose shape differs by level: replaces `schema` at the scopes named. */
  readonly scopeSchemas?: Partial<Record<SettingScope, z.ZodType<T>>>;
  /**
   * `versioned` (the default): written only by naming the version read, and never deleted, so
   * versions are never reused. `last_write_wins`: written by `set` and removed by `delete`.
   */
  readonly writePolicy?: "versioned" | "last_write_wins";
  /** Defaults to the workspace alone, so a workspace rule cannot be overridden by accident. */
  readonly scopes?: readonly SettingScope[];
}

/** Fails at definition time, rather than on first read, if the default breaks its own schema. */
export function defineSetting<T>(definition: SettingDefinition<T>): SettingDefinition<T> {
  definition.schema.parse(definition.defaultValue());
  if (definition.required && definition.writePolicy === "last_write_wins") {
    throw new Error(`Required setting ${definition.category}/${definition.key} must be versioned`);
  }
  return definition;
}

/** The schema that writes (and, without a `storedSchema`, reads) a value at `scope`. */
function schemaAt<T>(definition: SettingDefinition<T>, scope: SettingScope): z.ZodType<T> {
  return definition.scopeSchemas?.[scope] ?? definition.schema;
}

function assertWritePolicy(
  definition: SettingDefinition<unknown>,
  expected: "versioned" | "last_write_wins"
): void {
  const policy = definition.writePolicy ?? "versioned";
  if (policy !== expected) {
    throw new Error(`Setting ${definition.category}/${definition.key} is ${policy}`);
  }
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

function readStoredValue<T>(
  definition: SettingDefinition<T>,
  valueJson: string,
  scope: SettingScope
): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(valueJson);
  } catch (error) {
    if (definition.unreadableReadsAsDefault) return definition.defaultValue();
    throw error;
  }
  return (definition.storedSchema ?? schemaAt(definition, scope)).parse(parsed);
}

/**
 * A missing row is the setting's default; a present row that does not parse throws, so callers
 * fail closed rather than quietly reverting to the default.
 */
export function parseSetting<T>(
  definition: SettingDefinition<T>,
  row: unknown,
  scope: SettingScope = "workspace"
): Setting<T> {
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
    value: readStoredValue(definition, stored.value_json, scope),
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

/** A target as stored. Repository IDs (`owner/name`) are matched without regard to case. */
function storedTarget(target: SettingTarget): [scopeType: SettingScope, scopeId: string] {
  if (target.scope === "workspace") return ["workspace", ""];
  if (!target.id) throw new Error(`A ${target.scope} setting needs an ID`);
  return [target.scope, target.scope === "repo" ? target.id.toLowerCase() : target.id];
}

/**
 * The tables that own each scope's targets. A repository has none, so its settings are not tied
 * to a row elsewhere.
 */
const TARGET_TABLES: Partial<Record<SettingScope, string>> = {
  environment: "environments",
  team: "teams",
  user: "users",
};

/** True while the thing `target` names still exists. */
function targetExists(target: SettingTarget = WORKSPACE_TARGET): SqlCondition | undefined {
  const table = TARGET_TABLES[target.scope];
  if (!table) return undefined;
  const [, scopeId] = storedTarget(target);
  return { sql: `EXISTS (SELECT 1 FROM ${table} WHERE id = ?)`, params: [scopeId] };
}

/** A write found no environment, team, or user to save a setting for. */
export class SettingTargetMissingError extends Error {
  constructor(scope: SettingScope) {
    super(`The ${scope} this setting is for no longer exists`);
    this.name = "SettingTargetMissingError";
  }
}

/**
 * The condition that names one setting's row. Throws for a scope the definition does not allow.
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
  return {
    sql: "scope_type = ? AND scope_id = ? AND setting_category = ? AND key = ?",
    params: [...storedTarget(target), definition.category, definition.key],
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
 * True when the value saved for the thing named by `scopeIdColumn` is `value`, for queries that
 * must see a live setting in the same statement. Booleans only: the stored JSON is compared
 * exactly, which is safe for a value whose shape cannot grow.
 */
export function savedSettingIs(
  definition: SettingDefinition<boolean>,
  scope: Exclude<SettingScope, "workspace">,
  scopeIdColumn: SqlFragment,
  value: boolean
): SqlFragment {
  return sql`EXISTS (SELECT 1 FROM settings saved
    WHERE saved.scope_type = ${scope} AND saved.scope_id = ${scopeIdColumn}
      AND saved.setting_category = ${definition.category} AND saved.key = ${definition.key}
      AND saved.value_json = ${JSON.stringify(value)})`;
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
 * stored version is `expectedVersion` (0 meaning no row), `guard`, when given, holds, and the
 * environment, team, or user it is for still exists. Changes nothing otherwise. `scope_id` has no
 * foreign key, so this check is what keeps a late write from outliving its target. Callers that must write an audit record in the same transaction pass a guard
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
  assertWritePolicy(
    definition,
    input.expectedVersion === undefined ? "last_write_wins" : "versioned"
  );
  const conditions = [input.guard, targetExists(input.target)].filter(
    (condition) => condition !== undefined
  );
  const guardSql = conditions.map((condition) => `(${condition.sql})`).join(" AND ") || "1 = 1";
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
       WHERE ${guardSql}${version ? ` AND ${version.sql} = ?` : ""}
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
      ...conditions.flatMap((condition) => condition.params),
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
    .bind(...storedTarget(target));
}

/**
 * Reads and writes settings. Reading takes the definition, so a setting nobody has
 * saved comes back as its implicit default rather than as an absence the caller must handle.
 *
 * A read names one target and does not fall back to a wider scope. `version` 0 says nothing is
 * saved there, so a caller that layers scopes can tell and read the next one.
 */
export class SettingsStore {
  constructor(private readonly db: SqlDatabase) {}

  async get<T>(definition: SettingDefinition<T>, target?: SettingTarget): Promise<Setting<T>> {
    return parseSetting(
      definition,
      await selectSetting(this.db, definition, target).first(),
      target?.scope
    );
  }

  /** Like `get`, but null when nothing is saved at `target`. */
  async find<T>(
    definition: SettingDefinition<T>,
    target?: SettingTarget
  ): Promise<Setting<T> | null> {
    const row = await selectSetting(this.db, definition, target).first();
    return row || definition.required ? parseSetting(definition, row, target?.scope) : null;
  }

  /**
   * Compare-and-set on the version the caller read; `conflict` leaves the stored value alone, and
   * is also the answer when the target no longer exists.
   */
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
    const scope = input.target?.scope ?? "workspace";
    const valueJson = JSON.stringify(schemaAt(definition, scope).parse(input.value));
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
      setting: parseSetting(definition, read!.results[0], scope),
    };
  }

  /**
   * Save whatever is stored now, for a `last_write_wins` setting. Throws
   * `SettingTargetMissingError` rather than report a save that did not happen.
   */
  async set<T>(
    definition: SettingDefinition<T>,
    input: { target?: SettingTarget; value: T; actorUserId: string | null; now: number }
  ): Promise<void> {
    const scope = input.target?.scope ?? "workspace";
    const result = await upsertSetting(this.db, definition, {
      target: input.target,
      valueJson: JSON.stringify(schemaAt(definition, scope).parse(input.value)),
      actorUserId: input.actorUserId,
      now: input.now,
    }).run();
    if (result.meta.changes === 0) throw new SettingTargetMissingError(scope);
  }

  /** Return a `last_write_wins` setting to its default. */
  async delete(definition: SettingDefinition<unknown>, target?: SettingTarget): Promise<void> {
    assertWritePolicy(definition, "last_write_wins");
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
      setting: parseSetting(definition, row, scope),
    }));
  }
}
