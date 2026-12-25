import { describe, expect, it } from "vitest";
import { createSourceControlProvider } from "./index";
import { BitbucketSourceControlProvider } from "./bitbucket-provider";
import { GitHubSourceControlProvider } from "./github-provider";
import { GitLabSourceControlProvider } from "./gitlab-provider";
import { SourceControlProviderError } from "../errors";

describe("createSourceControlProvider", () => {
  it("creates github provider", () => {
    const provider = createSourceControlProvider({ provider: "github" });
    expect(provider).toBeInstanceOf(GitHubSourceControlProvider);
  });

  it("creates gitlab provider when config is provided", () => {
    const provider = createSourceControlProvider({
      provider: "gitlab",
      gitlab: { accessToken: "glpat-test" },
    });
    expect(provider).toBeInstanceOf(GitLabSourceControlProvider);
  });

  it("throws for gitlab without configuration", () => {
    expect(() => createSourceControlProvider({ provider: "gitlab" })).toThrow(
      SourceControlProviderError
    );
    expect(() => createSourceControlProvider({ provider: "gitlab" })).toThrow(
      "SCM provider 'gitlab' requires gitlab configuration."
    );
  });

  it("creates bitbucket provider when config is provided", () => {
    const provider = createSourceControlProvider({
      provider: "bitbucket",
      bitbucket: { accessToken: "bb-test", workspace: "acme" },
    });
    expect(provider).toBeInstanceOf(BitbucketSourceControlProvider);
  });

  it("throws for bitbucket without configuration", () => {
    const createBitbucketProvider = () => createSourceControlProvider({ provider: "bitbucket" });

    expect(createBitbucketProvider).toThrow(SourceControlProviderError);
    expect(createBitbucketProvider).toThrow(
      "SCM provider 'bitbucket' requires bitbucket configuration."
    );
  });

  it("throws for unknown provider values at runtime", () => {
    expect(() =>
      createSourceControlProvider({
        provider: "unknown" as unknown as "github",
      })
    ).toThrow("Unsupported source control provider: unknown");
  });
});
