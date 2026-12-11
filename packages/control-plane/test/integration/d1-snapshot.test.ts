import { applyD1Migrations, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

describe("D1 migration snapshot setup", () => {
  it("initializes all migrations cleanly with FK enforcement active", async () => {
    const recorded = (
      await env.DB.prepare(`SELECT name FROM d1_migrations ORDER BY id`).all<{ name: string }>()
    ).results.map((row) => row.name);

    expect(recorded).toEqual(env.TEST_MIGRATIONS.map((migration) => migration.name));

    const fkViolations = (await env.DB.prepare("PRAGMA foreign_key_check").all()).results;
    expect(fkViolations).toEqual([]);

    const builtinRoles = (
      await env.DB.prepare(`SELECT key FROM roles WHERE is_system = 1 ORDER BY key`).all<{
        key: string;
      }>()
    ).results.map((row) => row.key);
    expect(builtinRoles).toEqual(["administrator", "member", "owner", "viewer"]);

    // Subsequent applyD1Migrations calls must treat the snapshot ledger as up to date.
    await expect(applyD1Migrations(env.DB, env.TEST_MIGRATIONS)).resolves.toBeUndefined();

    // Foreign key enforcement must remain active after snapshot restoration.
    await expect(
      env.DB.prepare(
        `INSERT INTO user_role_assignments (user_id, role_id) VALUES ('nonexistent-user', 'role_builtin_member')`
      ).run()
    ).rejects.toThrow(/FOREIGN KEY constraint failed/i);
  });
});
