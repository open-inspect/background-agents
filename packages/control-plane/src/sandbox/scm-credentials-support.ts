import { SCM_CREDENTIALS_ROUTE } from "../routes/shared";
import type { SourceControlProviderName } from "../source-control";
import { resolveScmProviderFromEnv } from "../source-control/config";
import type { Env } from "../types";

/**
 * Whether sandboxes in this deployment may receive git credentials for its provider.
 *
 * Work that starts outside a provider-gated route, such as scheduled jobs and event firings,
 * checks this before starting a sandbox that opens a repository. It follows the credentials
 * route, so a provider added there is supported here without another change.
 */
export function supportsSandboxScmCredentials(env: Pick<Env, "SCM_PROVIDER">): boolean {
  const supported: readonly SourceControlProviderName[] =
    SCM_CREDENTIALS_ROUTE.supportedScmProviders;
  return supported.includes(resolveScmProviderFromEnv(env.SCM_PROVIDER));
}
