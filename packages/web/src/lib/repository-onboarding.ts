import { buildNewSessionLink } from "@/lib/new-session-link";

/** The composer prompt that starts an onboarding session for a repository. */
export function onboardingPrompt(repoFullName: string): string {
  return `Use the onboard-repository skill to onboard ${repoFullName}.`;
}

/** A web intent that opens the composer on the repository with the onboarding prompt. */
export function onboardingLink(repoFullName: string): string {
  return buildNewSessionLink({
    repositories: [repoFullName],
    prompt: onboardingPrompt(repoFullName),
    source: "onboarding",
  });
}
