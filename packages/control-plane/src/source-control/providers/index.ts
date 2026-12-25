/**
 * Source control provider factory and exports.
 */

import { SourceControlProviderError } from "../errors";
import type { SourceControlProvider, SourceControlProviderName } from "../types";
import { createBitbucketProvider } from "./bitbucket-provider";
import { createGitHubProvider } from "./github-provider";
import { createGitLabProvider } from "./gitlab-provider";
import type { BitbucketProviderConfig, GitHubProviderConfig, GitLabProviderConfig } from "./types";

// Types
export type { GitHubProviderConfig } from "./types";

// Providers
export { GitHubSourceControlProvider, createGitHubProvider } from "./github-provider";

/**
 * Factory configuration for selecting a source control provider.
 */
export interface SourceControlProviderFactoryConfig {
  provider: SourceControlProviderName;
  github?: GitHubProviderConfig;
  gitlab?: GitLabProviderConfig;
  bitbucket?: BitbucketProviderConfig;
}

/**
 * Create a source control provider implementation for the given provider name.
 */
export function createSourceControlProvider(
  config: SourceControlProviderFactoryConfig
): SourceControlProvider {
  switch (config.provider) {
    case "github":
      return createGitHubProvider(config.github ?? {});
    case "gitlab":
      if (!config.gitlab) {
        throw new SourceControlProviderError(
          "SCM provider 'gitlab' requires gitlab configuration.",
          "permanent"
        );
      }
      return createGitLabProvider(config.gitlab);
    case "bitbucket":
      if (!config.bitbucket) {
        throw new SourceControlProviderError(
          "SCM provider 'bitbucket' requires bitbucket configuration.",
          "permanent"
        );
      }
      return createBitbucketProvider(config.bitbucket);
    default: {
      const runtimeProvider = String(config.provider);
      const _exhaustive: never = config.provider;
      throw new SourceControlProviderError(
        `Unsupported source control provider: ${runtimeProvider}`,
        "permanent"
      );
    }
  }
}
