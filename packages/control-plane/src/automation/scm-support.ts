import { supportsSandboxScmCredentials } from "../sandbox/scm-credentials-support";
import { resolveScmProviderFromEnv } from "../source-control/config";
import { SourceControlProviderError } from "../source-control/errors";
import type { Env } from "../types";

/** The deployment's SCM provider cannot run this work at all, so every attempt fails alike. */
export class UnsupportedScmProviderError extends SourceControlProviderError {
  constructor(message: string) {
    super(message, "permanent");
    this.name = "UnsupportedScmProviderError";
  }
}

/**
 * Refuse to open repositories in an automation run whose sandbox could not get git credentials:
 * it could neither clone a private repository nor push.
 */
export function assertAutomationRepositoriesSupported(env: Pick<Env, "SCM_PROVIDER">): void {
  if (!supportsSandboxScmCredentials(env)) {
    const provider = resolveScmProviderFromEnv(env.SCM_PROVIDER);
    throw new UnsupportedScmProviderError(
      `Automations cannot open repositories yet with SCM provider '${provider}'.`
    );
  }
}
