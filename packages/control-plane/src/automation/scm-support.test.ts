import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AutomationRunRow } from "../db/automation-store";
import type { Logger } from "../logger";
import type { RequestContext } from "../routes/shared";
import type { Env } from "../types";
import { resolveAutomationRepositories } from "./repository";
import { assertAutomationRepositoriesSupported, UnsupportedScmProviderError } from "./scm-support";
import { resolveAutomationSessionTarget } from "./session-target";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const UNSUPPORTED = "Automations cannot open repositories yet with SCM provider 'bitbucket'.";
const bitbucketEnv = { SCM_PROVIDER: "bitbucket" } as Env;
const repository = { repo_owner: "acme", repo_name: "web", repo_id: 1, base_branch: "main" };

function resolveTarget(run: Partial<AutomationRunRow>) {
  const row = {
    repo_owner: null,
    repo_name: null,
    repo_id: null,
    base_branch: null,
    environment_id: null,
    ...run,
  } as AutomationRunRow;
  return resolveAutomationSessionTarget(bitbucketEnv, row, {} as RequestContext, {} as Logger);
}

beforeEach(() => {
  vi.resetAllMocks();
});

describe("assertAutomationRepositoriesSupported", () => {
  it.each([undefined, "github", "gitlab"])("allows SCM_PROVIDER=%s", (provider) => {
    expect(() => assertAutomationRepositoriesSupported({ SCM_PROVIDER: provider })).not.toThrow();
  });

  it("refuses bitbucket", () => {
    expect(() => assertAutomationRepositoriesSupported(bitbucketEnv)).toThrow(UNSUPPORTED);
  });
});

describe("automation launches on bitbucket", () => {
  it("fails every selected repository without calling the provider", async () => {
    await expect(resolveAutomationRepositories(bitbucketEnv, [repository])).resolves.toEqual([
      { requested: repository, repository: null, error: UNSUPPORTED },
    ]);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it.each([
    ["an environment", { environment_id: "env_1" }],
    ["a repository resolved by an earlier attempt", repository],
  ])("refuses a run that opens %s", async (_case, run) => {
    const refusal = resolveTarget(run);
    await expect(refusal).rejects.toThrow(UNSUPPORTED);
    await expect(refusal).rejects.toBeInstanceOf(UnsupportedScmProviderError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("still allows a run without a repository", async () => {
    await expect(resolveAutomationRepositories(bitbucketEnv, [])).resolves.toEqual([]);
    await expect(resolveTarget({})).resolves.toMatchObject({
      repoOwner: null,
      environmentId: null,
    });
  });
});
