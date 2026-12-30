import type { ModelProviderId } from "@open-inspect/shared/model-providers";
import { z } from "zod";
import type { SqlDatabase } from "./sql-database";
import { MS_PER_DAY } from "./utc-day";

const limitRowSchema = z.object({ daily_limit_usd: z.number().positive() });
const spentRowSchema = z.object({ spent: z.number().nullable() });
/** Requests older than this no longer matter to a daily limit and are deleted. */
const REQUEST_RETENTION_DAYS = 90;

/** A request counts at its reservation until its cost is known. */
const SPENT_ON_DAY = `SELECT SUM(COALESCE(cost_usd, reserved_usd))
  FROM model_provider_api_key_fallback_requests WHERE provider = ? AND day_index = ?`;

/**
 * Whether sessions on a connected account may carry on with the provider's API key at the
 * account's usage limit, and the ledger of what that cost on each UTC day. Off until a limit is
 * set.
 */
export class ApiKeyFallbackStore {
  constructor(private readonly db: SqlDatabase) {}

  /** The daily limit in USD, or null when the fallback is off. */
  async getDailyLimit(provider: ModelProviderId): Promise<number | null> {
    const row = await this.db
      .prepare("SELECT daily_limit_usd FROM model_provider_api_key_fallbacks WHERE provider = ?")
      .bind(provider)
      .first<unknown>();
    return row ? limitRowSchema.parse(row).daily_limit_usd : null;
  }

  async setDailyLimit(
    provider: ModelProviderId,
    dailyLimitUsd: number | null,
    actorId: string | null,
    now = Date.now()
  ): Promise<void> {
    if (dailyLimitUsd === null) {
      await this.db
        .prepare("DELETE FROM model_provider_api_key_fallbacks WHERE provider = ?")
        .bind(provider)
        .run();
      return;
    }
    await this.db
      .prepare(
        `INSERT INTO model_provider_api_key_fallbacks
           (provider, daily_limit_usd, updated_by, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (provider) DO UPDATE SET
           daily_limit_usd = excluded.daily_limit_usd,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`
      )
      .bind(provider, dailyLimitUsd, actorId, now)
      .run();
  }

  /** The current UTC day's cost, with unfinished requests at their reservation. */
  async getSpentToday(provider: ModelProviderId, now = Date.now()): Promise<number> {
    const row = await this.db
      .prepare(`SELECT (${SPENT_ON_DAY}) AS spent`)
      .bind(provider, dayIndex(now))
      .first<unknown>();
    return spentRowSchema.parse(row).spent ?? 0;
  }

  /**
   * Allow one request on the key and reserve its estimated cost, or return false when the
   * fallback is off or the day's limit is used up. One statement checks and reserves, so requests
   * that arrive together cannot all pass on the same total.
   */
  async reserve(request: {
    id: string;
    provider: ModelProviderId;
    sessionId: string;
    reservedUsd: number;
    now?: number;
  }): Promise<boolean> {
    const now = request.now ?? Date.now();
    const day = dayIndex(now);
    const [, inserted] = await this.db.batch([
      this.db
        .prepare(
          "DELETE FROM model_provider_api_key_fallback_requests WHERE provider = ? AND day_index < ?"
        )
        .bind(request.provider, day - REQUEST_RETENTION_DAYS),
      this.db
        .prepare(
          `INSERT INTO model_provider_api_key_fallback_requests
             (id, provider, session_id, day_index, reserved_usd, created_at)
           SELECT ?, provider, ?, ?, ?, ?
           FROM model_provider_api_key_fallbacks
           WHERE provider = ? AND daily_limit_usd > COALESCE((${SPENT_ON_DAY}), 0)`
        )
        .bind(
          request.id,
          request.sessionId,
          day,
          request.reservedUsd,
          now,
          request.provider,
          request.provider,
          day
        ),
    ]);
    return inserted.meta.changes > 0;
  }

  /** Replace a request's reservation with its cost. The first report stands. */
  async settle(id: string, sessionId: string, costUsd: number): Promise<void> {
    await this.db
      .prepare(
        `UPDATE model_provider_api_key_fallback_requests SET cost_usd = ?
         WHERE id = ? AND session_id = ? AND cost_usd IS NULL`
      )
      .bind(costUsd, id, sessionId)
      .run();
  }
}

function dayIndex(now: number): number {
  return Math.floor(now / MS_PER_DAY);
}
