import { BUILT_IN_ROLE_REGISTRY } from "@open-inspect/shared/rbac";
import { z } from "zod";
import type { SqlDatabase } from "./sql-database";

const OWNER_ROLE_ID = BUILT_IN_ROLE_REGISTRY.owner.id;

const candidateRowSchema = z.object({
  user_id: z.string(),
  github_user_id: z.string(),
  email: z.string().nullable(),
  email_verified: z.union([z.number(), z.boolean()]).nullable(),
  is_owner: z.union([z.number(), z.boolean()]),
});

/** An unsuspended workspace member who signs in with GitHub. */
export interface OrganizationSweepCandidate {
  userId: string;
  /** GitHub's numeric account id, which survives a login rename. */
  githubUserId: string;
  /** Only a verified address, since only a verified one can satisfy an email rule. */
  verifiedEmail: string | null;
  isOwner: boolean;
}

/** Reads the members the organization membership sweep considers. */
export class OrganizationLeaverStore {
  constructor(private readonly db: SqlDatabase) {}

  /**
   * Every GitHub identity of each unsuspended member who has signed in with
   * GitHub. Someone known only through the GitHub bot has no stored credential:
   * an organization rule never admitted them, so leaving one revokes nothing.
   */
  async listCandidates(): Promise<OrganizationSweepCandidate[]> {
    const { results } = await this.db
      .prepare(
        `SELECT u.id AS user_id, ui.provider_user_id AS github_user_id,
                u.email, u.email_verified,
                EXISTS (
                  SELECT 1 FROM user_role_assignments ura
                  WHERE ura.user_id = u.id AND ura.role_id = ?
                ) AS is_owner
           FROM users u
           JOIN user_identities ui ON ui.user_id = u.id AND ui.provider = 'github'
          WHERE u.suspended_at IS NULL
            AND EXISTS (
              SELECT 1 FROM user_identities signed_in
              WHERE signed_in.user_id = u.id AND signed_in.provider = 'github'
                AND signed_in.access_token IS NOT NULL AND signed_in.access_token <> ''
            )
            AND EXISTS (SELECT 1 FROM user_role_assignments ura WHERE ura.user_id = u.id)
          ORDER BY u.id`
      )
      .bind(OWNER_ROLE_ID)
      .all();
    return results.map((raw) => {
      const row = candidateRowSchema.parse(raw);
      return {
        userId: row.user_id,
        githubUserId: row.github_user_id,
        verifiedEmail: row.email && Boolean(row.email_verified) ? row.email : null,
        isOwner: Boolean(row.is_owner),
      };
    });
  }
}
