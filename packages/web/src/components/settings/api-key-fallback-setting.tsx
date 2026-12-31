"use client";

import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { API_KEY_FALLBACK_MAX_DAILY_LIMIT_USD } from "@open-inspect/shared/types/provider-accounts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useApiKeyFallback } from "@/hooks/use-api-key-fallback";

/**
 * What a ChatGPT account's sessions do at its usage limit: stop, or carry on with the API key.
 * `available` says both are connected. A limit that is set shows either way, so that it can't take
 * effect unseen when a key or an account is connected again.
 */
export function ApiKeyFallbackSetting({
  canManage,
  available,
}: {
  canManage: boolean;
  available: boolean;
}) {
  const { status, error, setDailyLimit } = useApiKeyFallback();
  const [draft, setDraft] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (error && available) {
    return <p className="p-4 text-xs text-warning">Could not load the API key fallback setting.</p>;
  }
  const on = status !== undefined && status.dailyLimitUsd !== null;
  if (!status || (!available && !on)) return null;

  const value = draft ?? status.dailyLimitUsd?.toString() ?? "";
  const limit = Number(value);
  const valid = value.trim() !== "" && limit > 0 && limit <= API_KEY_FALLBACK_MAX_DAILY_LIMIT_USD;

  async function save(dailyLimitUsd: number | null) {
    setSaving(true);
    try {
      await setDailyLimit(dailyLimitUsd);
      setDraft(null);
      toast.success(dailyLimitUsd === null ? "Fallback turned off" : "Fallback saved");
    } catch (caught) {
      toast.error(caught instanceof Error ? caught.message : "API key fallback request failed");
    } finally {
      setSaving(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (valid) void save(limit);
  }

  return (
    <form onSubmit={submit} className="space-y-3 border-t border-border-muted p-4">
      <div>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          API key fallback
          <span
            className={`rounded px-1.5 py-0.5 text-xs ${
              on ? "bg-success-muted text-success" : "bg-muted text-muted-foreground"
            }`}
          >
            {on ? "On" : "Off"}
          </span>
        </div>
        <p className="mt-1 text-xs text-muted-foreground">
          When a ChatGPT account reaches its usage limit, OpenCode sessions carry on with the
          default API key and go back to the account after the reset. OpenAI bills that use at API
          prices.
        </p>
        {on && (
          <p className="mt-1 text-xs text-muted-foreground">
            ${status.spentTodayUsd.toFixed(2)} of ${status.dailyLimitUsd?.toFixed(2)} used today
            (UTC).
          </p>
        )}
      </div>
      {canManage && (
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <Label htmlFor="api-key-fallback-limit" className="text-xs">
              Daily limit in USD
            </Label>
            <Input
              id="api-key-fallback-limit"
              type="number"
              inputMode="decimal"
              min="0"
              max={API_KEY_FALLBACK_MAX_DAILY_LIMIT_USD}
              step="any"
              className="mt-1 w-32"
              value={value}
              disabled={saving}
              onChange={(event) => setDraft(event.target.value)}
            />
          </div>
          <Button
            type="submit"
            size="sm"
            variant="subtle"
            disabled={saving || !valid || (on && limit === status.dailyLimitUsd)}
          >
            {on ? "Save limit" : "Turn on"}
          </Button>
          {on && (
            <Button
              type="button"
              size="sm"
              variant="subtle"
              disabled={saving}
              onClick={() => void save(null)}
            >
              Turn off
            </Button>
          )}
        </div>
      )}
    </form>
  );
}
