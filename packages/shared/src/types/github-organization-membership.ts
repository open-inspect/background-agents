import { z } from "zod";
import { githubLoginSchema } from "./github-identity";

/** Control-plane route the GitHub bot calls when GitHub reports an organization member removed. */
export const GITHUB_ORGANIZATION_MEMBER_REMOVED_PATH =
  "/internal/github-organization-member-removed";

/**
 * A person removed from a GitHub organization. The numeric `id` is the identity: logins can be
 * renamed or recycled, the provider user ID cannot.
 */
export const githubOrganizationMemberRemovedSchema = z
  .object({
    organization: githubLoginSchema,
    user: z.object({
      id: z.string().regex(/^[1-9]\d*$/, { error: "Invalid GitHub user ID" }),
      // Enterprise Managed User logins contain underscores, which githubLoginSchema rejects.
      // The login is informational; the ID is what identifies the person.
      login: z.string().trim().min(1),
    }),
  })
  .strict();

export type GitHubOrganizationMemberRemoved = z.infer<typeof githubOrganizationMemberRemovedSchema>;
