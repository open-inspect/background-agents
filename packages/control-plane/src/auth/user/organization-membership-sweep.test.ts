import { describe, expect, it, vi } from "vitest";
import type { AuthorizationStore } from "../../db/authorization-store";
import type { OrganizationSweepCandidate } from "../../db/organization-leaver-store";
import type { Logger } from "../../logger";
import {
  GitHubOrganizationDirectory,
  LOGIN_LOOKUP_DEADLINE_MS,
  ORGANIZATION_SWEEP_REASON_CODE,
  ORGANIZATION_SWEEP_SERVICE,
  SUSPENSION_DEADLINE_MS,
  OrganizationMembershipSweep,
  type OrganizationDirectory,
  type OrganizationSweepPolicy,
} from "./organization-membership-sweep";

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

function member(id: number, overrides: Partial<OrganizationSweepCandidate> = {}) {
  return {
    userId: `user-${id}`,
    githubUserId: String(id),
    verifiedEmail: null,
    isOwner: false,
    ...overrides,
  } satisfies OrganizationSweepCandidate;
}

function policy(overrides: Partial<OrganizationSweepPolicy["rules"]> = {}, allowAll = false) {
  return async (): Promise<OrganizationSweepPolicy> => ({
    rules: {
      allowedGitHubUsers: [],
      allowedEmails: [],
      allowedEmailDomains: [],
      allowedGitHubOrganizations: ["acme"],
      ...overrides,
    },
    unsafeAllowAllUsers: allowAll,
  });
}

/** A login for every account the tests use. */
const LOGINS: Record<string, string> = Object.fromEntries(
  Array.from({ length: 30 }, (_, i) => [String(i + 1), `login-${i + 1}`])
);

function directory(
  members: Record<string, number[]>,
  logins: Record<string, string | null> = LOGINS
): OrganizationDirectory {
  return {
    async listMemberIds(organization) {
      const ids = members[organization];
      if (!ids) throw new Error("not found");
      return new Set(ids.map(String));
    },
    async currentLogin(githubUserId) {
      const login = logins[githubUserId];
      if (login === undefined) throw new Error("lookup failed");
      return login;
    },
    async isActiveMember() {
      return false;
    },
  };
}

function store(candidates: OrganizationSweepCandidate[]) {
  const suspendMemberAsService = vi.fn<AuthorizationStore["suspendMemberAsService"]>(async () => ({
    status: "applied",
  }));
  return { listCandidates: async () => candidates, suspendMemberAsService };
}

/** Ten members; the ones listed in `left` are in no organization. */
function workspace(left: number[] = []) {
  const all = Array.from({ length: 10 }, (_, i) => member(i + 1));
  const stay = all.map((m) => Number(m.githubUserId)).filter((id) => !left.includes(id));
  return { all, stay };
}

describe("OrganizationMembershipSweep", () => {
  it("suspends a member who is in no admitting organization, and nobody else", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: stay }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ skipped: null, candidates: 10, leavers: 1, suspended: 1 });
    expect(persistence.suspendMemberAsService).toHaveBeenCalledExactlyOnceWith({
      targetUserId: "user-3",
      service: ORGANIZATION_SWEEP_SERVICE,
      requestId: "req-1",
      now: 5_000,
      reasonCode: ORGANIZATION_SWEEP_REASON_CODE,
      cause: { trigger: "github_organization_membership_sweep", organizations: "acme" },
    });
  });

  it("counts membership in any admitting organization", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubOrganizations: ["acme", "acme-labs"] }),
      directory({ acme: stay, "acme-labs": [3] }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result.leavers).toBe(0);
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("keeps a member another admission rule still admits", async () => {
    const all = [
      ...workspace().all.slice(0, 7),
      member(8),
      member(9, { verifiedEmail: "pat@partner.example" }),
      member(10, { verifiedEmail: "sam@vendor.example" }),
    ];
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({
        allowedGitHubUsers: ["contractor"],
        allowedEmails: ["pat@partner.example"],
        allowedEmailDomains: ["vendor.example"],
      }),
      directory({ acme: [1, 2, 3, 4, 5, 6, 7] }, { "8": "Contractor" }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ candidates: 7, leavers: 0, unverified: 0 });
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("treats a user's linked GitHub accounts as one member", async () => {
    const { all, stay } = workspace();
    const persistence = store([...all, member(99, { userId: "user-3" })]);

    const result = await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: stay }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ candidates: 10, leavers: 0 });
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("checks a username rule against the account's live login", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubUsers: ["contractor"] }),
      directory({ acme: stay }, { "3": "Contractor" }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ candidates: 9, leavers: 0, suspended: 0, unverified: 0 });
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it.each([
    ["live login matches no username rule", "someone-new"],
    ["GitHub account was deleted", null],
  ])("suspends a leaver whose %s", async (_, login) => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubUsers: ["contractor"] }),
      directory({ acme: stay }, { "3": login }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ candidates: 10, leavers: 1, suspended: 1, unverified: 0 });
    expect(persistence.suspendMemberAsService).toHaveBeenCalledWith(
      expect.objectContaining({ targetUserId: "user-3" })
    );
  });

  it("checks a user's other linked accounts when one was deleted", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store([...all, member(99, { userId: "user-3" })]);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubUsers: ["contractor"] }),
      directory({ acme: stay }, { "3": null, "99": "Contractor" }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ leavers: 0, suspended: 0, unverified: 0 });
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("does not let username-admitted outsiders push a real leaver over the limit", async () => {
    const { all } = workspace();
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubUsers: ["alice", "bob"] }),
      directory(
        { acme: [1, 2, 6, 7, 8, 9, 10] },
        { "3": "Alice", "4": "Bob", "5": "someone-else" }
      ),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ skipped: null, leavers: 1, suspended: 1 });
    expect(persistence.suspendMemberAsService).toHaveBeenCalledWith(
      expect.objectContaining({ targetUserId: "user-5" })
    );
  });

  it("leaves a leaver alone when their live login cannot be read", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubUsers: ["someone-else"] }),
      directory({ acme: stay }, {}),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ leavers: 1, suspended: 0, unverified: 1 });
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        event: "auth.organization_sweep_unverified",
        user_id: "user-3",
        error: "lookup failed",
      })
    );
  });

  it("stops and suspends nobody when the login lookups run past their deadline", async () => {
    const { all, stay } = workspace([3, 4, 5]);
    const persistence = store(all);
    let clock = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    const currentLogin = vi.fn(async () => {
      clock += LOGIN_LOOKUP_DEADLINE_MS / 2;
      return "someone-else";
    });

    try {
      const result = await new OrganizationMembershipSweep(
        policy({ allowedGitHubUsers: ["contractor"] }),
        { ...directory({ acme: stay }), currentLogin },
        persistence,
        persistence,
        log
      ).run(5_000, "req-1");

      expect(result).toMatchObject({ skipped: "login_lookups_timed_out", suspended: 0 });
      expect(currentLogin).toHaveBeenCalledTimes(2);
      expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("leaves a leaver alone when an email rule might admit an unstored address", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedEmailDomains: ["corp.example"] }),
      directory({ acme: stay }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ leavers: 1, suspended: 0, unverified: 1 });
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("reports email-rule holds even when there are too many leavers", async () => {
    const { all, stay } = workspace([3, 4, 5]);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedEmailDomains: ["corp.example"] }),
      directory({ acme: stay }),
      store(all),
      store(all),
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ skipped: null, leavers: 3, suspended: 0, unverified: 3 });
  });

  it("still reports owners who left when the leaver limit stops the run", async () => {
    const { stay } = workspace([1, 2, 3]);
    const all = workspace().all.map((m, i) => (i === 0 ? { ...m, isOwner: true } : m));

    const result = await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: stay }),
      store(all),
      store(all),
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ skipped: "too_many_leavers", ownersLeft: 1 });
  });

  it("never suspends an owner, and reports one who left", async () => {
    const { stay } = workspace([1]);
    const all = workspace().all.map((m, i) => (i === 0 ? { ...m, isOwner: true } : m));
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: stay }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ leavers: 1, suspended: 0, ownersLeft: 1 });
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it.each([
    [
      "no admitting organization is configured",
      policy({ allowedGitHubOrganizations: [] }),
      "no_organizations",
    ],
    ["every user is allowed", policy({}, true), "allow_all"],
    [
      "the policy cannot be read",
      async () => Promise.reject(new Error("db down")),
      "policy_unavailable",
    ],
  ] as const)("suspends nobody when %s", async (_, sweepPolicy, reason) => {
    const persistence = store(workspace().all);

    const result = await new OrganizationMembershipSweep(
      sweepPolicy,
      directory({ acme: [] }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result.skipped).toBe(reason);
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("logs why the policy could not be read", async () => {
    await new OrganizationMembershipSweep(
      async () => Promise.reject(new Error("policy row is invalid")),
      directory({ acme: [] }),
      store([]),
      store([]),
      log
    ).run(5_000, "req-1");

    expect(log.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        event: "auth.organization_sweep_policy_failed",
        error: "policy row is invalid",
      })
    );
  });

  it("suspends nobody when the GitHub App is not configured", async () => {
    const persistence = store(workspace().all);

    const result = await new OrganizationMembershipSweep(
      policy(),
      null,
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result.skipped).toBe("directory_unavailable");
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("suspends nobody when any admitting organization cannot be listed", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubOrganizations: ["acme", "gone"] }),
      directory({ acme: stay }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result.skipped).toBe("organization_unavailable");
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("suspends nobody when the result looks like a listing that lost its permission", async () => {
    const { all, stay } = workspace([2, 3, 4]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: stay }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ skipped: "too_many_leavers", leavers: 3 });
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("counts leavers whose login cannot be read toward the limit", async () => {
    const all = Array.from({ length: 30 }, (_, i) => member(i + 1));
    const stay = all.slice(12).map((m) => Number(m.githubUserId));
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubUsers: ["contractor"] }),
      directory({ acme: stay }, { "1": "login-1", "2": "login-2" }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({
      skipped: "too_many_leavers",
      candidates: 30,
      leavers: 12,
      unverified: 10,
    });
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("logs an error naming the leavers when the limit stops the run", async () => {
    const { all, stay } = workspace([2, 3, 4]);

    await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: stay }),
      store(all),
      store(all),
      log
    ).run(5_000, "req-1");

    expect(log.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        event: "auth.organization_sweep_too_many_leavers",
        leavers: 3,
        limit: 2,
        user_ids: ["user-2", "user-3", "user-4"],
      })
    );
  });

  it("does not let an outside owner use up a small workspace's limit", async () => {
    const all = workspace()
      .all.slice(0, 7)
      .map((m, i) => (i === 0 ? { ...m, isOwner: true } : m));
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: [3, 4, 5, 6, 7] }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ skipped: null, leavers: 2, suspended: 1, ownersLeft: 1 });
    expect(persistence.suspendMemberAsService).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ targetUserId: "user-2" })
    );
  });

  it("still reads logins when outside owners push the total past the lookup bound", async () => {
    const all = Array.from({ length: 100 }, (_, i) => member(i + 1, { isOwner: i < 10 }));
    const logins = Object.fromEntries(
      all.map((m) => [m.githubUserId, m.githubUserId === "11" ? "Contractor" : `l${m.userId}`])
    );
    const persistence = store(all);

    // Ten owners and seventeen others are outside; a username rule admits one of the others.
    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubUsers: ["contractor"] }),
      directory({ acme: all.slice(27).map((m) => Number(m.githubUserId)) }, logins),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ skipped: null, suspended: 16, ownersLeft: 10 });
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalledWith(
      expect.objectContaining({ targetUserId: "user-11" })
    );
  });

  it("keeps a member the listing missed but a direct check finds", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);
    const isActiveMember = vi.fn(async (login: string, organization: string) => {
      return login === "login-3" && organization === "acme-labs";
    });

    const result = await new OrganizationMembershipSweep(
      policy({ allowedGitHubOrganizations: ["acme", "acme-labs"] }),
      { ...directory({ acme: stay, "acme-labs": [] }), isActiveMember },
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ leavers: 0, suspended: 0, unverified: 0 });
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("leaves a leaver alone when their membership cannot be rechecked", async () => {
    const { all, stay } = workspace([3]);
    const persistence = store(all);

    const result = await new OrganizationMembershipSweep(
      policy(),
      {
        ...directory({ acme: stay }),
        isActiveMember: async () => Promise.reject(new Error("recheck failed")),
      },
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ leavers: 1, suspended: 0, unverified: 1 });
    expect(persistence.suspendMemberAsService).not.toHaveBeenCalled();
  });

  it("leaves the remaining leavers for the next run when rechecking runs out of time", async () => {
    const { all, stay } = workspace([3, 4]);
    const persistence = store(all);
    let clock = 0;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);

    try {
      const result = await new OrganizationMembershipSweep(
        policy(),
        {
          ...directory({ acme: stay }),
          isActiveMember: async () => {
            clock += SUSPENSION_DEADLINE_MS;
            return false;
          },
        },
        persistence,
        persistence,
        log
      ).run(5_000, "req-1");

      expect(result).toMatchObject({ leavers: 2, suspended: 1, unverified: 1 });
    } finally {
      now.mockRestore();
    }
  });

  it("carries on past a member it cannot suspend", async () => {
    const { all, stay } = workspace([3, 4]);
    const persistence = store(all);
    persistence.suspendMemberAsService.mockRejectedValueOnce(new Error("busy"));

    const result = await new OrganizationMembershipSweep(
      policy(),
      directory({ acme: stay }),
      persistence,
      persistence,
      log
    ).run(5_000, "req-1");

    expect(result).toMatchObject({ suspended: 1, errored: 1 });
  });
});

describe("GitHubOrganizationDirectory", () => {
  function page(ids: number[]) {
    return new Response(JSON.stringify(ids.map((id) => ({ id, login: `l${id}` }))), {
      status: 200,
    });
  }

  it("lists every page of members, including private ones", async () => {
    const first = Array.from({ length: 100 }, (_, i) => i + 1);
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(page(first))
      .mockResolvedValueOnce(page([101]));

    const ids = await new GitHubOrganizationDirectory(
      async (org) => `tok-${org}`,
      fetcher
    ).listMemberIds("acme");

    expect(ids.size).toBe(101);
    expect(ids.has("101")).toBe(true);
    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toContain("/orgs/acme/members?filter=all&per_page=100&page=1");
    expect((init!.headers as Record<string, string>).Authorization).toBe("Bearer tok-acme");
  });

  it("throws rather than returning a partial list when GitHub refuses", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 403 }));

    await expect(
      new GitHubOrganizationDirectory(async (org) => `tok-${org}`, fetcher).listMemberIds("acme")
    ).rejects.toThrow(/403/);
  });

  it("reads an account's current login by its id", async () => {
    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response(JSON.stringify({ login: "Renamed" }), { status: 200 }));

    const login = await new GitHubOrganizationDirectory(
      async (org) => `tok-${org}`,
      fetcher
    ).currentLogin("42", "acme");

    expect(login).toBe("Renamed");
    expect(String(fetcher.mock.calls[0]![0])).toBe("https://api.github.com/user/42");
  });

  it("reads a deleted account as null, and any other refusal as an error", async () => {
    const answering = (status: number) =>
      new GitHubOrganizationDirectory(
        async (org) => `tok-${org}`,
        vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status }))
      );

    expect(await answering(404).currentLogin("42", "acme")).toBeNull();
    await expect(answering(403).currentLogin("42", "acme")).rejects.toThrow(/403/);
  });

  it("reads one account's membership, and only an active one counts", async () => {
    const answering = (body: string, status: number) => {
      const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(body, { status }));
      return {
        fetcher,
        directory: new GitHubOrganizationDirectory(async (org) => `tok-${org}`, fetcher),
      };
    };

    const active = answering(JSON.stringify({ state: "active" }), 200);
    expect(await active.directory.isActiveMember("mona", "acme")).toBe(true);
    expect(String(active.fetcher.mock.calls[0]![0])).toBe(
      "https://api.github.com/orgs/acme/memberships/mona"
    );
    const pending = answering(JSON.stringify({ state: "pending" }), 200);
    expect(await pending.directory.isActiveMember("mona", "acme")).toBe(false);
    expect(await answering("", 404).directory.isActiveMember("mona", "acme")).toBe(false);
    await expect(answering("", 403).directory.isActiveMember("mona", "acme")).rejects.toThrow(
      /403/
    );
  });
});
