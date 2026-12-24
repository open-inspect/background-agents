/**
 * The workspace's personal access token policy: the `security/api_access_policy` workspace
 * setting, replaced whole under a version compare-and-set, with its audit event written in the same transaction as the change.
 */

import {
  personalAccessTokenPolicySchema,
  type PersonalAccessTokenPolicy,
  type PersonalAccessTokenPolicySnapshot,
} from "@open-inspect/shared/types/personal-access-tokens";
import { rolePermissionPredicate } from "../authorization/permission-sql";
import type { SqlDatabase } from "./sql-database";
import { API_ACCESS_POLICY_SETTING } from "./setting-definitions";
import {
  currentSettingVersion,
  parseSetting,
  selectSetting,
  upsertSetting,
  SettingsStore,
  type Setting,
  type SettingValue,
} from "./settings-store";

function toSnapshot(
  setting: Setting<SettingValue<typeof API_ACCESS_POLICY_SETTING>>
): PersonalAccessTokenPolicySnapshot {
  return {
    ...setting.value,
    revision: setting.version,
    // The seeded row carries no edit time.
    updatedAt: setting.version === 0 ? null : setting.updatedAt,
    updatedByUserId: setting.updatedByUserId,
  };
}

function rulesOf(policy: PersonalAccessTokenPolicy): PersonalAccessTokenPolicy {
  return {
    enabled: policy.enabled,
    mcpEnabled: policy.mcpEnabled,
    oauthEnabled: policy.oauthEnabled,
    oauthClientIds: policy.oauthClientIds,
    maxLifetimeDays: policy.maxLifetimeDays,
    allowedPermissions: policy.allowedPermissions,
  };
}

export type ReplacePersonalAccessTokenPolicyResult =
  | { status: "applied"; policy: PersonalAccessTokenPolicySnapshot }
  | { status: "actor_authorization_changed"; policy: PersonalAccessTokenPolicySnapshot }
  | { status: "conflict"; policy: PersonalAccessTokenPolicySnapshot };

export class PersonalAccessTokenPolicyStore {
  private readonly settings: SettingsStore;

  constructor(private readonly db: SqlDatabase) {
    this.settings = new SettingsStore(db);
  }

  async get(): Promise<PersonalAccessTokenPolicySnapshot> {
    return toSnapshot(await this.settings.get(API_ACCESS_POLICY_SETTING));
  }

  /**
   * Replace the policy if it is still at `expectedRevision` and the actor still has authority.
   * Authorization, the audit insert, and the update share one transaction, so the event is written
   * exactly when the authorized change is.
   *
   * The audit's `before` is read here and used only when it is at `expectedRevision` itself: every
   * change bumps the revision, so a snapshot at that revision is exactly the policy the guarded
   * update replaces, whatever other administrators save around this request.
   */
  async replace(input: {
    expectedRevision: number;
    policy: PersonalAccessTokenPolicy;
    actorUserId: string;
    requestId: string;
    now: number;
  }): Promise<ReplacePersonalAccessTokenPolicyResult> {
    const before = await this.get();
    if (before.revision !== input.expectedRevision) return { status: "conflict", policy: before };
    const parsed = personalAccessTokenPolicySchema.parse(input.policy);
    // A write that omits the MCP or OAuth switch or the client list keeps it, so the audit records
    // the value actually stored.
    const after = {
      ...parsed,
      mcpEnabled: parsed.mcpEnabled ?? before.mcpEnabled,
      oauthEnabled: parsed.oauthEnabled ?? before.oauthEnabled,
      oauthClientIds:
        parsed.oauthClientIds === undefined ? before.oauthClientIds : parsed.oauthClientIds,
    };
    const permission = rolePermissionPredicate("workspace.personal_access_tokens.manage");
    const actor = `EXISTS (
      SELECT 1 FROM users u
      JOIN user_role_assignments assignment ON assignment.user_id = u.id
      JOIN roles r ON r.id = assignment.role_id
      WHERE u.id = ? AND u.suspended_at IS NULL AND ${permission.sql}
    )`;
    const actorValues = [input.actorUserId, ...permission.values];
    const auditId = crypto.randomUUID();
    const current = currentSettingVersion(API_ACCESS_POLICY_SETTING);
    const [authorization, , write, stored] = await this.db.batch([
      // Capture the denial in the same snapshot as the writes, not in a later authorization read.
      this.db.prepare(`SELECT ${actor} AS authorized`).bind(...actorValues),
      this.db
        .prepare(
          `INSERT INTO authorization_audit_events
             (id, occurred_at, request_id, principal_kind, actor_user_id_snapshot, action,
              resource_type, resource_id, reason_code, operation_result, metadata_json)
           SELECT ?, ?, ?, 'user', ?, 'workspace.personal_access_token_policy_updated',
                  'personal_access_token_policy', 'workspace',
                  'workspace.personal_access_token_policy_updated', 'applied', ?
           WHERE ${actor} AND ${current.sql} = ?`
        )
        .bind(
          auditId,
          input.now,
          input.requestId,
          input.actorUserId,
          JSON.stringify({
            before: rulesOf(before),
            requested: { expectedRevision: input.expectedRevision },
            after,
          }),
          ...actorValues,
          ...current.params,
          input.expectedRevision
        ),
      upsertSetting(this.db, API_ACCESS_POLICY_SETTING, {
        valueJson: JSON.stringify(API_ACCESS_POLICY_SETTING.schema.parse(after)),
        expectedVersion: input.expectedRevision,
        actorUserId: input.actorUserId,
        now: input.now,
        guard: {
          sql: "EXISTS (SELECT 1 FROM authorization_audit_events WHERE id = ? AND operation_result = 'applied')",
          params: [auditId],
        },
      }),
      selectSetting(this.db, API_ACCESS_POLICY_SETTING),
    ]);
    if (!(authorization.results[0] as { authorized: number }).authorized) {
      return { status: "actor_authorization_changed", policy: before };
    }
    // The row this update wrote, not a later read another administrator's save could overtake.
    if (write!.meta.changes > 0) {
      const written = parseSetting(API_ACCESS_POLICY_SETTING, stored!.results[0]);
      return { status: "applied", policy: toSnapshot(written) };
    }
    return { status: "conflict", policy: await this.get() };
  }
}
