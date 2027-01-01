import { describe, expect, it } from "vitest";
import { parseNewSessionLinkQuery } from "./new-session-link";
import { onboardingLink } from "./repository-onboarding";

describe("onboardingLink", () => {
  it("opens the composer on the repository with the onboarding prompt", () => {
    expect(parseNewSessionLinkQuery(onboardingLink("acme/web").slice(1))).toMatchObject({
      repositories: ["acme/web"],
      prompt: "Use the onboard-repository skill to onboard acme/web.",
      source: "onboarding",
    });
  });
});
