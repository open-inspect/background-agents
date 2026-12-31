import { z } from "zod";
import type { SqlStorage } from "./sql-storage";

const rowSchema = z.object({ sandbox_id: z.string() });

/** Which sandbox last moved this session's model requests to the provider's API key, if any. */
export class ApiKeyFallbackRepository {
  constructor(private readonly sql: SqlStorage) {}

  getSandboxId(): string | null {
    const [row] = this.sql.exec("SELECT sandbox_id FROM api_key_fallback").toArray();
    return row ? rowSchema.parse(row).sandbox_id : null;
  }

  setSandboxId(sandboxId: string | null): void {
    if (sandboxId === null) {
      this.sql.exec("DELETE FROM api_key_fallback");
      return;
    }
    this.sql.exec(
      `INSERT INTO api_key_fallback (singleton, sandbox_id) VALUES (1, ?)
       ON CONFLICT (singleton) DO UPDATE SET sandbox_id = excluded.sandbox_id`,
      sandboxId
    );
  }
}
