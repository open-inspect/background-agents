import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, URL as NodeURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_ENABLED_MODELS } from "@open-inspect/shared/models";
import { z } from "zod";
import { applyMigrations } from "../node/migrate";
import { createNodeSqlDatabase } from "../node/sqlite-database";
import type { SqlDatabase } from "./sql-database";
import {
  ADMISSION_RULES_SETTING,
  API_ACCESS_POLICY_SETTING,
  ENABLED_MODELS_SETTING,
  INTEGRATION_SETTINGS,
  SETTING_DEFINITIONS,
} from "./setting-definitions";
import * as definitionsModule from "./setting-definitions";
import {
  defineSetting,
  deleteScopeSettings,
  parseSetting,
  type SettingTarget,
  SettingsStore,
  SettingTargetMissingError,
} from "./settings-store";

const migrations = fileURLToPath(
  new NodeURL("../../../../terraform/d1/migrations", import.meta.url)
);

const EXAMPLE = defineSetting({
  category: "example",
  key: "limits",
  schema: z.strictObject({ max: z.number().int(), labels: z.array(z.string()) }),
  defaultValue: () => ({ max: 5, labels: [] }),
});

const OTHER = defineSetting({
  category: "example",
  key: "other",
  schema: z.boolean(),
  defaultValue: () => false,
});

describe("SettingsStore (Node SQLite)", () => {
  let sqlite: DatabaseSync;
  let db: SqlDatabase;
  let store: SettingsStore;

  beforeEach(() => {
    sqlite = new DatabaseSync(":memory:");
    applyMigrations(sqlite, migrations);
    // The environments, teams, and users that these tests save settings for.
    sqlite.exec(`
      INSERT INTO environments (id, name) VALUES ('env_1', 'one'), ('same-id', 'two');
      INSERT INTO teams (id, slug, name, created_at, updated_at)
        VALUES ('same-id', 'same', 'Same', 1, 1), ('t', 't', 'T', 1, 1);
      INSERT INTO users (id, created_at, updated_at) VALUES ('same-id', 1, 1);
    `);
    db = createNodeSqlDatabase(sqlite);
    store = new SettingsStore(db);
  });
  afterEach(() => sqlite.close());

  it("returns the implicit default at version 0 when nothing is saved", async () => {
    expect(await store.get(EXAMPLE)).toEqual({
      value: { max: 5, labels: [] },
      valueJson: null,
      version: 0,
      updatedAt: null,
      updatedByUserId: null,
    });
  });

  it("hands each reader its own copy of the default", async () => {
    const first = await store.get(EXAMPLE);
    first.value.labels.push("mutated");
    expect((await store.get(EXAMPLE)).value.labels).toEqual([]);
  });

  it("rejects a default that does not satisfy its own schema", () => {
    expect(() =>
      defineSetting({
        ...EXAMPLE,
        key: "bad",
        defaultValue: () => ({ max: "x" }) as never,
      })
    ).toThrow();
  });

  it("creates a row at version 1, then advances the version on each change", async () => {
    expect(
      await store.put(EXAMPLE, {
        value: { max: 9, labels: ["a"] },
        expectedVersion: 0,
        actorUserId: "editor",
        now: 100,
      })
    ).toEqual({
      status: "applied",
      setting: {
        value: { max: 9, labels: ["a"] },
        valueJson: '{"max":9,"labels":["a"]}',
        version: 1,
        updatedAt: 100,
        updatedByUserId: "editor",
      },
    });
    const second = await store.put(EXAMPLE, {
      value: { max: 10, labels: [] },
      expectedVersion: 1,
      actorUserId: "other-editor",
      now: 200,
    });
    expect(second).toMatchObject({
      status: "applied",
      setting: { version: 2, updatedAt: 200, updatedByUserId: "other-editor" },
    });
    expect(
      sqlite.prepare("SELECT created_at, updated_at FROM settings WHERE key = 'limits'").get()
    ).toEqual({
      created_at: 100,
      updated_at: 200,
    });
  });

  it.each([
    ["creating over an existing row", 0, 1],
    ["updating from a stale version", 1, 2],
    ["updating a row that does not exist", 3, 0],
  ])("reports a conflict and keeps the stored value when %s", async (_name, expected, stored) => {
    if (stored > 0)
      for (let version = 0; version < stored; version += 1)
        await store.put(EXAMPLE, {
          value: { max: version, labels: [] },
          expectedVersion: version,
          actorUserId: null,
          now: 1,
        });
    const before = await store.get(EXAMPLE);
    const result = await store.put(EXAMPLE, {
      value: { max: 99, labels: [] },
      expectedVersion: expected,
      actorUserId: null,
      now: 2,
    });
    expect(result.status).toBe("conflict");
    expect(result.setting).toEqual(before);
    expect(
      sqlite.prepare("SELECT COUNT(*) AS n FROM settings WHERE setting_category = 'example'").get()
    ).toEqual({
      n: stored > 0 ? 1 : 0,
    });
  });

  it("validates a value before writing it", async () => {
    await expect(
      store.put(EXAMPLE, {
        value: { max: 1.5, labels: [] },
        expectedVersion: 0,
        actorUserId: null,
        now: 1,
      })
    ).rejects.toThrow();
    expect((await store.get(EXAMPLE)).version).toBe(0);
  });

  it("keeps settings independent by category and key", async () => {
    await store.put(EXAMPLE, {
      value: { max: 1, labels: [] },
      expectedVersion: 0,
      actorUserId: null,
      now: 1,
    });
    expect((await store.get(OTHER)).version).toBe(0);
    expect(
      (await store.put(OTHER, { value: true, expectedVersion: 0, actorUserId: null, now: 2 }))
        .status
    ).toBe("applied");
    expect((await store.get(EXAMPLE)).version).toBe(1);
    expect((await store.get(OTHER)).value).toBe(true);
  });

  it("stores a null actor, e.g. for system writes", async () => {
    await store.put(OTHER, { value: true, expectedVersion: 0, actorUserId: null, now: 1 });
    expect((await store.get(OTHER)).updatedByUserId).toBeNull();
  });

  it("refuses an empty category or key", () => {
    const insert = (category: string, key: string) =>
      sqlite
        .prepare(
          "INSERT INTO settings (setting_category, key, value_json, version, created_at, updated_at) VALUES (?, ?, '1', 1, 1, 1)"
        )
        .run(category, key);
    expect(() => insert("", "k")).toThrow();
    expect(() => insert("c", "")).toThrow();
  });

  describe("scopes", () => {
    const SCOPED = defineSetting({
      ...EXAMPLE,
      key: "scoped",
      scopes: ["workspace", "repo", "environment", "team", "user"],
    });

    function save(max: number, target?: SettingTarget) {
      return store.put(SCOPED, {
        target,
        value: { max, labels: [] },
        expectedVersion: 0,
        actorUserId: null,
        now: 1,
      });
    }

    it("keeps a separate value and version for every target", async () => {
      const targets: SettingTarget[] = [
        { scope: "workspace" },
        { scope: "repo", id: "group/subgroup/app" },
        { scope: "environment", id: "same-id" },
        { scope: "team", id: "same-id" },
        { scope: "user", id: "same-id" },
      ];
      for (const [max, target] of targets.entries())
        expect((await save(max, target)).status).toBe("applied");
      for (const [max, target] of targets.entries())
        expect(await store.get(SCOPED, target)).toMatchObject({ value: { max }, version: 1 });
    });

    it("does not fall back to the workspace value", async () => {
      await save(9);
      expect(await store.get(SCOPED, { scope: "team", id: "t" })).toMatchObject({
        value: { max: 5 },
        version: 0,
      });
    });

    it("matches repositories without regard to case", async () => {
      await save(1, { scope: "repo", id: "Owner/App" });
      expect((await store.get(SCOPED, { scope: "repo", id: "owner/app" })).version).toBe(1);
    });

    it("refuses a scope the definition does not allow, or a missing ID", async () => {
      await expect(store.get(EXAMPLE, { scope: "user", id: "u" })).rejects.toThrow("user scope");
      await expect(store.get(SCOPED, { scope: "user", id: "" })).rejects.toThrow("needs an ID");
    });

    it.each([
      ["workspace", "an-id"],
      ["team", ""],
    ])("refuses a %s row with scope_id '%s'", (scopeType, scopeId) => {
      expect(() =>
        sqlite
          .prepare(
            "INSERT INTO settings (scope_type, scope_id, setting_category, key, value_json, version, created_at, updated_at) VALUES (?, ?, 'c', 'k', '1', 1, 1, 1)"
          )
          .run(scopeType, scopeId)
      ).toThrow();
    });
  });

  describe("a target that no longer exists", () => {
    const SCOPED = defineSetting({
      ...EXAMPLE,
      key: "preference",
      scopes: ["environment", "team", "user"],
      writePolicy: "last_write_wins",
    });
    const value = { max: 1, labels: [] };
    const write = { value, actorUserId: null, now: 1 };

    it.each(["environment", "team", "user"] as const)(
      "saves nothing for a missing %s, and says so",
      async (scope) => {
        const target = { scope, id: "gone" };
        await expect(store.set(SCOPED, { ...write, target })).rejects.toThrow(
          SettingTargetMissingError
        );
        const versioned = { ...SCOPED, writePolicy: "versioned" as const };
        expect((await store.put(versioned, { ...write, target, expectedVersion: 0 })).status).toBe(
          "conflict"
        );
        expect(await store.find(SCOPED, target)).toBeNull();
      }
    );

    it("does not overwrite a row left behind by its target", async () => {
      const target = { scope: "environment", id: "same-id" } as const;
      await store.set(SCOPED, { ...write, target });
      sqlite.exec("DELETE FROM environments WHERE id = 'same-id'");
      await expect(
        store.set(SCOPED, { ...write, value: { max: 2, labels: [] }, target })
      ).rejects.toThrow(SettingTargetMissingError);
      expect((await store.get(SCOPED, target)).value.max).toBe(1);
    });
  });

  describe("parseSetting", () => {
    const row = {
      value_json: '{"max":1,"labels":[]}',
      version: 3,
      updated_at: 10,
      updated_by_user_id_snapshot: "editor",
    };

    it("preserves the raw stored JSON alongside the validated value", () => {
      const valueJson = JSON.stringify({ max: 1, labels: ["x"] }, null, 2);
      expect(parseSetting(EXAMPLE, { ...row, value_json: valueJson })).toEqual({
        value: { max: 1, labels: ["x"] },
        valueJson,
        version: 3,
        updatedAt: 10,
        updatedByUserId: "editor",
      });
    });

    it.each([
      { value_json: "broken" },
      { value_json: "{}" },
      { value_json: '{"max":1,"labels":[],"extra":true}' },
      { version: 0 },
      { version: -1 },
      { version: 1.5 },
      { version: Number.MAX_SAFE_INTEGER + 1 },
      { updated_at: -1 },
      { updated_at: null },
      { updated_at: "10" },
      { updated_by_user_id_snapshot: "" },
      { updated_by_user_id_snapshot: 10 },
      { updated_by_user_id_snapshot: undefined },
    ])("fails closed on invalid stored fields %j", (invalid) => {
      expect(() => parseSetting(EXAMPLE, { ...row, ...invalid })).toThrow();
    });
  });

  it("names the admission rules setting under the security category", () => {
    expect(ADMISSION_RULES_SETTING).toMatchObject({
      category: "security",
      key: "admission_rules",
    });
  });

  describe("deleteScopeSettings and last-write-wins", () => {
    const target = { scope: "environment", id: "env_1" } as const;
    const SCOPED = defineSetting({
      ...EXAMPLE,
      key: "scoped",
      scopes: ["environment", "repo"],
      writePolicy: "last_write_wins",
    });

    it("saves over whatever is stored, lists by target, and clears a deleted thing", async () => {
      for (const max of [1, 2])
        await store.set(SCOPED, {
          target,
          value: { max, labels: [] },
          actorUserId: null,
          now: max,
        });
      expect(await store.list(SCOPED, "environment")).toMatchObject([
        { scopeId: "env_1", setting: { value: { max: 2 }, version: 2 } },
      ]);
      await deleteScopeSettings(db, target).run();
      expect(await store.list(SCOPED, "environment")).toEqual([]);
    });

    it("clears a repository named in any case", async () => {
      await store.set(SCOPED, {
        target: { scope: "repo", id: "Acme/App" },
        value: { max: 1, labels: [] },
        actorUserId: null,
        now: 1,
      });
      await deleteScopeSettings(db, { scope: "repo", id: "ACME/app" }).run();
      expect(await store.list(SCOPED, "repo")).toEqual([]);
    });

    it("finds only what is saved", async () => {
      expect(await store.find(SCOPED, target)).toBeNull();
      await store.set(SCOPED, {
        target,
        value: { max: 1, labels: [] },
        actorUserId: null,
        now: 1,
      });
      expect(await store.find(SCOPED, target)).toMatchObject({ value: { max: 1 }, version: 1 });
    });

    it("keeps a versioned setting from being overwritten or deleted", async () => {
      const value = API_ACCESS_POLICY_SETTING.defaultValue();
      await expect(
        store.set(API_ACCESS_POLICY_SETTING, { value, actorUserId: null, now: 1 })
      ).rejects.toThrow("is versioned");
      await expect(store.delete(API_ACCESS_POLICY_SETTING)).rejects.toThrow("is versioned");
      await expect(
        store.put(SCOPED, {
          target,
          value: { max: 1, labels: [] },
          expectedVersion: 0,
          actorUserId: null,
          now: 1,
        })
      ).rejects.toThrow("is last_write_wins");
    });

    it("keeps a single-value setting beside an integration's config document", async () => {
      const { slack } = INTEGRATION_SETTINGS;
      const flag = defineSetting<boolean>({
        category: slack.category,
        key: "example_flag",
        schema: z.boolean(),
        defaultValue: () => false,
        scopes: ["repo"],
        writePolicy: "last_write_wins",
      });
      const repo = { scope: "repo", id: "a/b" } as const;
      await store.set(slack, { target: repo, value: {}, actorUserId: null, now: 1 });
      await store.set(flag, { target: repo, value: true, actorUserId: null, now: 2 });
      expect((await store.get(flag, repo)).value).toBe(true);
      expect(await store.list(slack, "repo")).toMatchObject([{ setting: { value: {} } }]);
    });

    it("validates each scope with its own schema", async () => {
      const { github } = INTEGRATION_SETTINGS;
      const write = { value: { enabledRepos: [] }, actorUserId: null, now: 1 };
      await store.set(github, write);
      await expect(
        store.set(github, { ...write, target: { scope: "repo", id: "a/b" } })
      ).rejects.toThrow();
    });
  });

  describe("migration 0115", () => {
    function migrate(seed: string) {
      const before = mkdtempSync(join(tmpdir(), "migrations-"));
      for (const name of readdirSync(migrations))
        if (name < "0115") copyFileSync(join(migrations, name), join(before, name));
      const old = new DatabaseSync(":memory:");
      applyMigrations(old, before);
      rmSync(before, { recursive: true });
      old.exec(seed);
      applyMigrations(old, migrations);
      return { old, settings: new SettingsStore(createNodeSqlDatabase(old)) };
    }

    it("stores only the required API policy for an installation that never edited", async () => {
      const { old, settings } = migrate("SELECT 1");
      expect(old.prepare("SELECT key, version FROM settings").all()).toEqual([
        { key: "api_access_policy", version: 0 },
      ]);
      expect((await settings.get(API_ACCESS_POLICY_SETTING)).value).toEqual(
        API_ACCESS_POLICY_SETTING.defaultValue()
      );
      old.close();
    });

    it("carries over enabled models and the API policy with their revisions", async () => {
      const { old, settings } = migrate(`
        INSERT INTO model_preferences (id, enabled_models, updated_at, revision)
          VALUES ('global', '["openai/gpt-5.4"]', 20, 3);
        UPDATE workspace_personal_access_token_policy SET enabled = 0, max_lifetime_days = 30,
          allowed_permissions_json = '["sessions.read"]', revision = 5, updated_at = 40,
          updated_by_user_id_snapshot = 'editor';
      `);
      expect(await settings.get(ENABLED_MODELS_SETTING)).toMatchObject({
        value: ["openai/gpt-5.4"],
        version: 3,
        updatedAt: 20,
      });
      expect(await settings.get(API_ACCESS_POLICY_SETTING)).toMatchObject({
        value: {
          enabled: false,
          mcpEnabled: true,
          oauthEnabled: true,
          maxLifetimeDays: 30,
          allowedPermissions: ["sessions.read"],
          oauthClientIds: null,
        },
        version: 5,
        updatedAt: 40,
        updatedByUserId: "editor",
      });
      old.close();
    });

    it("moves integration and user preference rows to their scopes", () => {
      const { old } = migrate(`
        INSERT INTO users (id, created_at, updated_at) VALUES ('u1', 1, 1);
        INSERT INTO environments (id, name, created_at, updated_at) VALUES ('env_1', 'e', 1, 1);
        INSERT INTO integration_settings VALUES ('scm', '{}', 1, 2);
        INSERT INTO integration_repo_settings VALUES ('github', 'acme/app', '{}', 1, 2);
        INSERT INTO integration_repo_settings VALUES ('github', 'Acme/App', '{}', 1, 2);
        INSERT INTO integration_environment_settings VALUES ('sandbox', 'env_1', '{}', 1, 2);
        INSERT INTO memory_preferences VALUES ('u1', 0, 3);
      `);
      expect(
        old
          .prepare(
            "SELECT scope_type, scope_id, key, value_json FROM settings WHERE key <> 'api_access_policy' ORDER BY scope_type"
          )
          .all()
      ).toEqual([
        { scope_type: "environment", scope_id: "env_1", key: "config", value_json: "{}" },
        { scope_type: "repo", scope_id: "acme/app", key: "config", value_json: "{}" },
        {
          scope_type: "user",
          scope_id: "u1",
          key: "include_personal_memories",
          value_json: "false",
        },
        { scope_type: "workspace", scope_id: "", key: "config", value_json: "{}" },
      ]);
      old.close();
    });

    it.each(["broken", '["a",broken]'])(
      "reads unreadable model preferences %s as the default, and lets a save replace them",
      async (stored) => {
        const { old, settings } = migrate(
          `INSERT INTO model_preferences (id, enabled_models, updated_at) VALUES ('global', '${stored}', 1)`
        );
        const current = await settings.get(ENABLED_MODELS_SETTING);
        expect(current).toMatchObject({ value: DEFAULT_ENABLED_MODELS, version: 1 });
        const saved = await settings.put(ENABLED_MODELS_SETTING, {
          value: ["openai/gpt-5.4"],
          expectedVersion: 1,
          actorUserId: null,
          now: 2,
        });
        expect(saved).toMatchObject({ status: "applied", setting: { version: 2 } });
        old.close();
      }
    );
  });

  it("lists every definition, with no two naming the same row", () => {
    const exported = Object.entries(definitionsModule)
      .filter(([name]) => name.endsWith("_SETTING"))
      .map(([, definition]) => definition)
      .concat(Object.values(INTEGRATION_SETTINGS));
    expect(new Set(SETTING_DEFINITIONS)).toEqual(new Set(exported));
    const rows = SETTING_DEFINITIONS.map(({ category, key }) => `${category}/${key}`);
    expect(new Set(rows).size).toBe(rows.length);
  });

  it("rejects writes that the read schema would have silently trimmed", async () => {
    const write = { expectedVersion: 0, actorUserId: null, now: 1 };
    await expect(
      store.put(ENABLED_MODELS_SETTING, { ...write, value: ["retired/model" as never] })
    ).rejects.toThrow();
    await expect(
      store.put(API_ACCESS_POLICY_SETTING, {
        ...write,
        value: {
          ...API_ACCESS_POLICY_SETTING.defaultValue(),
          oauthClientIds: ["http://localhost/client"],
        },
      })
    ).rejects.toThrow();
  });

  it("neither reads nor recreates a required setting whose row is gone", async () => {
    sqlite.exec("DELETE FROM settings WHERE key = 'api_access_policy'");
    await expect(store.get(API_ACCESS_POLICY_SETTING)).rejects.toThrow("is missing");
    await expect(
      store.put(API_ACCESS_POLICY_SETTING, {
        value: API_ACCESS_POLICY_SETTING.defaultValue(),
        expectedVersion: 0,
        actorUserId: null,
        now: 1,
      })
    ).rejects.toThrow("is missing");
    expect(sqlite.prepare("SELECT COUNT(*) AS n FROM settings").get()).toEqual({ n: 0 });
  });
});
