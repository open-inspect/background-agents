/**
 * Which emoji the card uses for each role. A workspace may name custom emoji
 * (the pull request ones default to uploaded `pr-open` and friends); a name
 * Slack rejects as unknown is remembered, per workspace, and its role uses the
 * standard fallback from then on. The memory expires so a later upload is
 * picked up without anyone resetting anything.
 */

import { createKvCacheStore } from "@open-inspect/shared/cache-store";
import {
  SESSION_CARD_EMOJI_DEFAULTS,
  SESSION_CARD_EMOJI_FALLBACKS,
  type SessionCardEmoji,
  type SessionCardEmojiRole,
} from "@open-inspect/shared/types/integrations";
import type { Env } from "../types";

export type CardEmoji = Record<SessionCardEmojiRole, string>;

const MISSING_EMOJI_KEY = "slack-emoji-missing";
const MISSING_EMOJI_TTL_MS = 24 * 60 * 60 * 1000;
/** The most missing names remembered; the configurable roles cannot exceed it. */
const MAX_MISSING_NAMES = 16;

const ROLES = Object.keys(SESSION_CARD_EMOJI_DEFAULTS) as SessionCardEmojiRole[];

/** The configured names with defaults filled in, ignoring the missing-emoji memory. */
export function configuredCardEmoji(configured: SessionCardEmoji | undefined): CardEmoji {
  return { ...SESSION_CARD_EMOJI_DEFAULTS, ...stripUndefined(configured) };
}

function stripUndefined(value: SessionCardEmoji | undefined): SessionCardEmoji {
  return Object.fromEntries(
    Object.entries(value ?? {}).filter(([, name]) => name !== undefined)
  ) as SessionCardEmoji;
}

/** Replace the roles whose name is known to be missing with their fallback. Pure. */
export function resolveCardEmoji(configured: CardEmoji, missing: ReadonlySet<string>): CardEmoji {
  const resolved = { ...configured };
  for (const role of ROLES) {
    if (missing.has(configured[role])) resolved[role] = SESSION_CARD_EMOJI_FALLBACKS[role];
  }
  return resolved;
}

/** The fallback for a configured name, or undefined when the name is already the fallback. */
export function fallbackFor(configured: CardEmoji, name: string): string | undefined {
  const role = ROLES.find((candidate) => configured[candidate] === name);
  const fallback = role ? SESSION_CARD_EMOJI_FALLBACKS[role] : undefined;
  return fallback && fallback !== name ? fallback : undefined;
}

export async function loadMissingEmoji(env: Env): Promise<Set<string>> {
  try {
    const raw = await createKvCacheStore(env.SLACK_KV).get(MISSING_EMOJI_KEY, "json");
    return new Set(
      Array.isArray(raw) ? raw.filter((name): name is string => typeof name === "string") : []
    );
  } catch {
    return new Set();
  }
}

export async function markEmojiMissing(env: Env, name: string): Promise<void> {
  const missing = await loadMissingEmoji(env);
  if (missing.has(name)) return;
  const names = [...missing, name].slice(-MAX_MISSING_NAMES);
  await createKvCacheStore(env.SLACK_KV).put(MISSING_EMOJI_KEY, JSON.stringify(names), {
    ttlMs: MISSING_EMOJI_TTL_MS,
  });
}

/** The emoji to use now for a card's configuration. */
export async function currentCardEmoji(
  env: Env,
  configured: SessionCardEmoji | undefined
): Promise<CardEmoji> {
  return resolveCardEmoji(configuredCardEmoji(configured), await loadMissingEmoji(env));
}
