/**
 * Daily suspension of members who have left every admitting GitHub organization.
 *
 * Organization membership is checked only at sign-in, and a browser session
 * renews for as long as it is used, so removing someone from the organization
 * does not stop them. This sweep closes that gap: it lists each admitting
 * organization's members with that organization's own GitHub App installation
 * token and suspends anyone who signs in with GitHub, is in none of them, and
 * is not admitted by a user, email or domain rule. Suspension also ends their
 * browser sessions.
 *
 * It fails closed. Any organization it cannot list, or a result that would
 * suspend more members than `MAX_LEAVER_SHARE` allows, suspends nobody: a token
 * that lost the Members permission sees only public members, and that must
 * read as an outage rather than as most of the workspace having left. A member
 * it cannot prove is outside every other admission rule is left alone, but still
 * counts toward that limit. Each remaining leaver's membership is read again
 * directly before they are suspended.
 */

import { z } from "zod";
import type { AdmissionRules } from "@open-inspect/shared/admission-settings";
import type { Logger } from "../../logger";
import type { AuthorizationStore } from "../../db/authorization-store";
import type { OrganizationSweepCandidate } from "../../db/organization-leaver-store";

/** Daily at 04:41 UTC; off every other job's minute so no two fire together. */
export const ORGANIZATION_MEMBERSHIP_SWEEP_CRON = "41 4 * * *";

/** The service name recorded on the audit rows this sweep writes. */
export const ORGANIZATION_SWEEP_SERVICE = "github-organization-sweep";
export const ORGANIZATION_SWEEP_REASON_CODE = "github_organization_membership_lost";
const ORGANIZATION_SWEEP_TRIGGER = "github_organization_membership_sweep";

/** Above this share of non-Owner candidates leaving in one run, the sweep suspends nobody. */
export const MAX_LEAVER_SHARE = 0.2;

/** Leavers a run may suspend however large the workspace; a larger result waits for a person. */
export const MAX_LEAVERS_PER_RUN = 25;

/** User ids named in the log line when a run stops at the limit. */
const MAX_LOGGED_LEAVERS = 50;

const MEMBERS_PAGE_SIZE = 100;
/** 100 pages of 100 members; an organization larger than this is not listed in one run. */
const MAX_MEMBER_PAGES = 100;
const GITHUB_TIMEOUT_MS = 10_000;

/** Once a run's login lookups have taken this long, it starts no more and suspends nobody. */
export const LOGIN_LOOKUP_DEADLINE_MS = 60_000;

/** Once rechecking and suspending leavers has taken this long, the rest wait for the next run. */
export const SUSPENSION_DEADLINE_MS = 60_000;

const membersPageSchema = z.array(z.object({ id: z.number() }));
const accountSchema = z.object({ login: z.string() });
const membershipSchema = z.object({ state: z.enum(["active", "pending"]) });

/** Reads organization membership and account logins from GitHub. */
export interface OrganizationDirectory {
  listMemberIds(organization: string): Promise<Set<string>>;
  /**
   * The account's current login, read through `organization`'s credentials, or
   * null when GitHub has no such account.
   */
  currentLogin(githubUserId: string, organization: string): Promise<string | null>;
  /** Whether `login` is an active member of `organization` right now. */
  isActiveMember(login: string, organization: string): Promise<boolean>;
}

export interface OrganizationSweepCandidates {
  listCandidates(): Promise<OrganizationSweepCandidate[]>;
}

export interface OrganizationSweepPolicy {
  rules: AdmissionRules;
  unsafeAllowAllUsers: boolean;
}

export type OrganizationSweepSkip =
  | "no_organizations"
  | "allow_all"
  | "directory_unavailable"
  | "policy_unavailable"
  | "organization_unavailable"
  | "login_lookups_timed_out"
  | "too_many_leavers";

export interface OrganizationSweepResult {
  skipped: OrganizationSweepSkip | null;
  /** Users, not identities: a user may link more than one GitHub account. */
  candidates: number;
  leavers: number;
  suspended: number;
  /** Owners who left; never suspended automatically. */
  ownersLeft: number;
  /** Leavers who could not be proven to have lost access; counted in `leavers`, never suspended. */
  unverified: number;
  errored: number;
}

/** A workspace member and every GitHub identity linked to them. */
interface SweepUser {
  userId: string;
  githubUserIds: string[];
  verifiedEmail: string | null;
  isOwner: boolean;
}

/** Calls GitHub with a per-organization installation token. */
export class GitHubOrganizationDirectory implements OrganizationDirectory {
  constructor(
    private readonly tokenFor: (organization: string) => Promise<string>,
    private readonly fetcher: typeof fetch = globalThis.fetch.bind(globalThis),
    private readonly userAgent = "Open-Inspect-Control-Plane"
  ) {}

  private async get(url: string, token: string): Promise<Response> {
    return this.fetcher(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": this.userAgent,
      },
      signal: AbortSignal.timeout(GITHUB_TIMEOUT_MS),
    });
  }

  async listMemberIds(organization: string): Promise<Set<string>> {
    const token = await this.tokenFor(organization);
    const ids = new Set<string>();
    for (let page = 1; page <= MAX_MEMBER_PAGES; page++) {
      const response = await this.get(
        `https://api.github.com/orgs/${encodeURIComponent(organization)}/members` +
          `?filter=all&per_page=${MEMBERS_PAGE_SIZE}&page=${page}`,
        token
      );
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Listing ${organization} members failed with status ${response.status}`);
      }
      const members = membersPageSchema.parse(await response.json());
      for (const member of members) ids.add(String(member.id));
      if (members.length < MEMBERS_PAGE_SIZE) return ids;
    }
    throw new Error(`${organization} has more members than one sweep lists`);
  }

  async currentLogin(githubUserId: string, organization: string): Promise<string | null> {
    const token = await this.tokenFor(organization);
    const response = await this.get(
      `https://api.github.com/user/${encodeURIComponent(githubUserId)}`,
      token
    );
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return null;
      throw new Error(
        `Reading GitHub account ${githubUserId} failed with status ${response.status}`
      );
    }
    return accountSchema.parse(await response.json()).login;
  }

  async isActiveMember(login: string, organization: string): Promise<boolean> {
    const token = await this.tokenFor(organization);
    const response = await this.get(
      `https://api.github.com/orgs/${encodeURIComponent(organization)}` +
        `/memberships/${encodeURIComponent(login)}`,
      token
    );
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return false;
      throw new Error(
        `Reading a membership of ${organization} failed with status ${response.status}`
      );
    }
    return membershipSchema.parse(await response.json()).state === "active";
  }
}

function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  return at > 0 && at < email.length - 1 ? email.slice(at + 1).toLowerCase() : null;
}

/** Whether the user's stored verified email is admitted by an email or domain rule. */
export function admittedByEmail(
  user: Pick<SweepUser, "verifiedEmail">,
  rules: AdmissionRules
): boolean {
  const email = user.verifiedEmail?.toLowerCase();
  if (!email) return false;
  if (rules.allowedEmails.includes(email)) return true;
  const domain = emailDomain(email);
  return domain !== null && rules.allowedEmailDomains.includes(domain);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The run's login lookups used up `LOGIN_LOOKUP_DEADLINE_MS`. */
class LoginLookupDeadlineError extends Error {}

/**
 * Whether a username rule admits any of the user's live logins. A deleted
 * account has no login, so it matches no rule. Throws when a lookup fails, or
 * when `deadline` (epoch milliseconds) has passed before one starts.
 */
async function liveLoginAllowed(
  user: SweepUser,
  rules: AdmissionRules,
  directory: OrganizationDirectory,
  organization: string,
  deadline: number
): Promise<boolean> {
  for (const id of user.githubUserIds) {
    if (Date.now() >= deadline) throw new LoginLookupDeadlineError();
    const login = await directory.currentLogin(id, organization);
    if (login !== null && rules.allowedGitHubUsers.includes(login.toLowerCase())) return true;
  }
  return false;
}

/**
 * Whether any of the user's accounts is an active member of an admitting
 * organization, read one account at a time. The paged listing can miss someone
 * when another member is removed while it is being read.
 */
async function isStillMember(
  user: SweepUser,
  organizations: readonly string[],
  directory: OrganizationDirectory
): Promise<boolean> {
  for (const id of user.githubUserIds) {
    const login = await directory.currentLogin(id, organizations[0]!);
    if (login === null) continue;
    for (const organization of organizations) {
      if (await directory.isActiveMember(login, organization)) return true;
    }
  }
  return false;
}

/** How many non-Owner leavers a run may suspend out of `candidates` non-Owners. */
function leaverLimit(candidates: number): number {
  return Math.min(MAX_LEAVERS_PER_RUN, Math.max(1, Math.floor(candidates * MAX_LEAVER_SHARE)));
}

/** Folds identity rows into one entry per user. */
function groupByUser(rows: readonly OrganizationSweepCandidate[]): SweepUser[] {
  const users = new Map<string, SweepUser>();
  for (const row of rows) {
    const user = users.get(row.userId) ?? {
      userId: row.userId,
      githubUserIds: [],
      verifiedEmail: row.verifiedEmail,
      isOwner: row.isOwner,
    };
    user.githubUserIds.push(row.githubUserId);
    users.set(row.userId, user);
  }
  return [...users.values()];
}

export class OrganizationMembershipSweep {
  constructor(
    private readonly policy: () => Promise<OrganizationSweepPolicy>,
    private readonly directory: OrganizationDirectory | null,
    private readonly store: OrganizationSweepCandidates,
    private readonly authorization: Pick<AuthorizationStore, "suspendMemberAsService">,
    private readonly log: Logger
  ) {}

  async run(now: number, requestId: string): Promise<OrganizationSweepResult> {
    const result: OrganizationSweepResult = {
      skipped: null,
      candidates: 0,
      leavers: 0,
      suspended: 0,
      ownersLeft: 0,
      unverified: 0,
      errored: 0,
    };
    const skip = (reason: OrganizationSweepSkip): OrganizationSweepResult => {
      result.skipped = reason;
      this.report(result);
      return result;
    };

    let policy: OrganizationSweepPolicy;
    try {
      policy = await this.policy();
    } catch (error) {
      this.log.error("Organization membership sweep could not read the admission policy", {
        event: "auth.organization_sweep_policy_failed",
        error: errorMessage(error),
      });
      return skip("policy_unavailable");
    }
    const { rules } = policy;
    const organizations = rules.allowedGitHubOrganizations;
    if (organizations.length === 0) return skip("no_organizations");
    if (policy.unsafeAllowAllUsers) return skip("allow_all");
    const directory = this.directory;
    if (!directory) return skip("directory_unavailable");

    const members = new Set<string>();
    for (const organization of organizations) {
      try {
        for (const id of await directory.listMemberIds(organization)) members.add(id);
      } catch (error) {
        this.log.error("Organization membership sweep could not list an organization", {
          event: "auth.organization_sweep_list_failed",
          organization,
          error: errorMessage(error),
        });
        return skip("organization_unavailable");
      }
    }

    const everyone = groupByUser(await this.store.listCandidates()).filter(
      (user) => !admittedByEmail(user, rules)
    );
    const outside = everyone.filter((user) => !user.githubUserIds.some((id) => members.has(id)));
    // Sign-in checks a username rule against the live login, and a stored login
    // is often missing or stale, so every outside user is looked up live. Past
    // this bound the run would stop at the leaver limit anyway, so skip lookups.
    const admittedByLogin = new Set<SweepUser>();
    // Kept apart from the admitted: a failed lookup must not shrink the leaver
    // count, or an outage would make the limit easier to pass.
    const unverified = new Set<SweepUser>();
    const usernameRules = rules.allowedGitHubUsers.length;
    const outsideNonOwners = outside.filter((user) => !user.isOwner).length;
    if (usernameRules > 0 && outsideNonOwners <= MAX_LEAVERS_PER_RUN + usernameRules) {
      const deadline = Date.now() + LOGIN_LOOKUP_DEADLINE_MS;
      for (const user of outside) {
        try {
          const allowed = await liveLoginAllowed(
            user,
            rules,
            directory,
            organizations[0]!,
            deadline
          );
          if (allowed) admittedByLogin.add(user);
        } catch (error) {
          if (error instanceof LoginLookupDeadlineError) {
            this.log.warn("Organization membership sweep ran out of time reading logins", {
              event: "auth.organization_sweep_lookups_timed_out",
              outside: outside.length,
              deadline_ms: LOGIN_LOOKUP_DEADLINE_MS,
            });
            return skip("login_lookups_timed_out");
          }
          unverified.add(user);
          result.unverified += 1;
          this.log.warn("A leaver's login could not be read; not suspended", {
            event: "auth.organization_sweep_unverified",
            user_id: user.userId,
            error: errorMessage(error),
          });
        }
      }
    }
    const candidates = everyone.filter((user) => !admittedByLogin.has(user));
    result.candidates = candidates.length;
    const leavers = outside.filter((user) => !admittedByLogin.has(user));
    result.leavers = leavers.length;

    for (const owner of leavers.filter((user) => user.isOwner)) {
      result.ownersLeft += 1;
      this.log.warn("An owner is no longer in any admitting organization", {
        event: "auth.organization_sweep_owner_left",
        user_id: owner.userId,
      });
    }
    if (rules.allowedEmails.length > 0 || rules.allowedEmailDomains.length > 0) {
      // Sign-in admits by any verified email, but only the primary one is stored,
      // so no leaver can be proven unadmitted; report each for a person instead.
      for (const leaver of leavers.filter((user) => !user.isOwner && !unverified.has(user))) {
        result.unverified += 1;
        this.log.warn("A leaver might still be admitted by another rule; not suspended", {
          event: "auth.organization_sweep_unverified",
          user_id: leaver.userId,
        });
      }
      this.report(result);
      return result;
    }
    // Owners are never suspended, so they neither use up the limit nor raise it.
    const removable = leavers.filter((user) => !user.isOwner);
    const limit = leaverLimit(candidates.filter((user) => !user.isOwner).length);
    if (removable.length > limit) {
      this.log.error("Organization membership sweep found too many leavers; suspended nobody", {
        event: "auth.organization_sweep_too_many_leavers",
        leavers: removable.length,
        limit,
        candidates: result.candidates,
        unverified: result.unverified,
        user_ids: removable.slice(0, MAX_LOGGED_LEAVERS).map((user) => user.userId),
      });
      return skip("too_many_leavers");
    }

    const deadline = Date.now() + SUSPENSION_DEADLINE_MS;
    for (const leaver of removable.filter((user) => !unverified.has(user))) {
      if (Date.now() >= deadline) {
        result.unverified += 1;
        this.log.warn("The sweep ran out of time before rechecking a leaver; not suspended", {
          event: "auth.organization_sweep_unverified",
          user_id: leaver.userId,
        });
        continue;
      }
      try {
        if (await isStillMember(leaver, organizations, directory)) {
          result.leavers -= 1;
          continue;
        }
      } catch (error) {
        result.unverified += 1;
        this.log.warn("A leaver's membership could not be rechecked; not suspended", {
          event: "auth.organization_sweep_unverified",
          user_id: leaver.userId,
          error: errorMessage(error),
        });
        continue;
      }
      try {
        const { status } = await this.authorization.suspendMemberAsService({
          targetUserId: leaver.userId,
          service: ORGANIZATION_SWEEP_SERVICE,
          requestId,
          now,
          reasonCode: ORGANIZATION_SWEEP_REASON_CODE,
          cause: {
            trigger: ORGANIZATION_SWEEP_TRIGGER,
            organizations: organizations.join(","),
          },
        });
        if (status === "applied") result.suspended += 1;
        // Became an Owner after the candidates were read.
        else if (status === "conflict") result.ownersLeft += 1;
      } catch (error) {
        result.errored += 1;
        this.log.warn("Organization membership sweep could not suspend a member", {
          event: "auth.organization_sweep_suspend_failed",
          user_id: leaver.userId,
          error: errorMessage(error),
        });
      }
    }
    this.report(result);
    return result;
  }

  private report(result: OrganizationSweepResult): void {
    this.log.info("Organization membership sweep finished", {
      event: "auth.organization_sweep_finished",
      skipped: result.skipped,
      candidates: result.candidates,
      leavers: result.leavers,
      suspended: result.suspended,
      owners_left: result.ownersLeft,
      unverified: result.unverified,
      errored: result.errored,
    });
  }
}
