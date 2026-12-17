import { describe, expect, it } from "vitest";
import {
  GITHUB_REVIEW_DEFAULTS,
  MAX_GITHUB_REVIEW_SKIPPED_BRANCH_PATTERNS,
  githubBotSettingsSchema,
  githubReviewSettingsSchema,
  matchGitHubReviewSkippedBranch,
  resolveGitHubReviewSettings,
} from "./integrations";

describe("githubReviewSettingsSchema", () => {
  it("accepts every setting", () => {
    expect(
      githubReviewSettingsSchema.parse({
        timing: "every_commit_when_ready",
        costLimitUsd: 12.5,
        skippedBranchPatterns: [" ^gh-readonly-queue/ "],
      })
    ).toEqual({
      timing: "every_commit_when_ready",
      costLimitUsd: 12.5,
      skippedBranchPatterns: ["^gh-readonly-queue/"],
    });
  });

  it("accepts a cleared cost limit", () => {
    expect(githubReviewSettingsSchema.parse({ costLimitUsd: null })).toEqual({
      costLimitUsd: null,
    });
  });

  it.each([
    { timing: "hourly" },
    { costLimitUsd: 0 },
    { costLimitUsd: -1 },
    { costLimitUsd: Number.POSITIVE_INFINITY },
    { skippedBranchPatterns: ["("] },
    { skippedBranchPatterns: [""] },
    { skippedBranchPatterns: ["a".repeat(201)] },
    {
      skippedBranchPatterns: Array.from(
        { length: MAX_GITHUB_REVIEW_SKIPPED_BRANCH_PATTERNS + 1 },
        (_, i) => `^b${i}/`
      ),
    },
    { unknown: true },
  ])("rejects %o", (value) => {
    expect(githubReviewSettingsSchema.safeParse(value).success).toBe(false);
  });

  it("is part of the GitHub bot settings", () => {
    expect(githubBotSettingsSchema.parse({ reviews: { timing: "every_commit" } })).toEqual({
      reviews: { timing: "every_commit" },
    });
  });
});

describe("resolveGitHubReviewSettings", () => {
  it("fills unset settings from the defaults", () => {
    expect(resolveGitHubReviewSettings(undefined)).toEqual(GITHUB_REVIEW_DEFAULTS);
    expect(resolveGitHubReviewSettings({ costLimitUsd: 5 })).toEqual({
      ...GITHUB_REVIEW_DEFAULTS,
      costLimitUsd: 5,
    });
  });

  it("keeps a cleared cost limit", () => {
    expect(resolveGitHubReviewSettings({ costLimitUsd: null }).costLimitUsd).toBeNull();
  });
});

describe("matchGitHubReviewSkippedBranch", () => {
  it("returns the first matching pattern", () => {
    expect(
      matchGitHubReviewSkippedBranch("gh-readonly-queue/main/pr-1-abc", [
        "^release/",
        "^gh-readonly-queue/",
        "queue",
      ])
    ).toBe("^gh-readonly-queue/");
  });

  it("matches a ref by its branch name", () => {
    expect(
      matchGitHubReviewSkippedBranch("refs/heads/gh-readonly-queue/main/pr-1", [
        "^gh-readonly-queue/",
      ])
    ).toBe("^gh-readonly-queue/");
  });

  it("returns null without a match, and ignores patterns that do not compile", () => {
    expect(matchGitHubReviewSkippedBranch("feature/x", ["^release/", "("])).toBeNull();
    expect(matchGitHubReviewSkippedBranch("feature/x", [])).toBeNull();
  });
});
