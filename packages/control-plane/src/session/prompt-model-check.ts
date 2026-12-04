import type { HarnessId } from "@open-inspect/shared/harnesses";
import type { ProviderConnection } from "@open-inspect/shared/model-providers";
import { HarnessAdmissionError, validateHarnessExecution } from "../harness-admission";
import type { SqlDatabase } from "../db/sql-database";
import type { Logger } from "../logger";

export interface PromptModelCheckDeps {
  db: SqlDatabase;
  getHarness: () => HarnessId;
  /** Usually cached (`createProviderConnectionsCache`): this runs on every enqueue and dispatch. */
  readProviderConnections: () => Promise<ProviderConnection[]>;
  providerAuthenticationError: (model: string) => Promise<string | null>;
  log: Pick<Logger, "warn">;
}

/**
 * The per-prompt model check a session runs at enqueue and dispatch. Returns the reason the
 * model cannot run, or null.
 *
 * It also refuses a model whose provider was disconnected after the session started. When the
 * connection status cannot be read it is treated as unknown and that check is skipped, rather
 * than failing the prompt: admission checked the connection when the session (or the prompt's
 * model override) was accepted, and credentials are resolved fresh when the sandbox starts, so a
 * provider that really is gone still fails there. A transient D1 error therefore neither fails
 * the prompt nor throws out of the queue and strands it.
 */
export function createPromptModelCheck(
  deps: PromptModelCheckDeps
): (model: string) => Promise<string | null> {
  return async (model) => {
    let providerConnections: ProviderConnection[] | undefined;
    try {
      providerConnections = await deps.readProviderConnections();
    } catch (error) {
      deps.log.warn("provider_connections.unavailable", {
        event: "provider_connections.unavailable",
        model,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    try {
      await validateHarnessExecution(
        deps.db,
        { harness: deps.getHarness(), model },
        undefined,
        providerConnections
      );
    } catch (error) {
      if (error instanceof HarnessAdmissionError) return error.message;
      throw error;
    }
    return deps.providerAuthenticationError(model);
  };
}
