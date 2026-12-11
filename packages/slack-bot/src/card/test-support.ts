/**
 * A stand-in for the card's Durable Object namespace in node tests: one real
 * `SessionCardCore` per session id over in-memory storage, reached through the
 * same request shape the bot uses. Alarms are recorded, not scheduled; a test
 * runs one with `runAlarm`.
 */

import { runCardOp, type CardOp } from "./card-do";
import { SessionCardCore, type CardStorage } from "./core";
import type { Env } from "../types";

export function createFakeCardStorage() {
  const values = new Map<string, unknown>();
  let alarmAt: number | null = null;
  const storage: CardStorage = {
    get: async <T>(key: string) => values.get(key) as T | undefined,
    put: async (key, value) => {
      values.set(key, structuredClone(value));
    },
    deleteAll: async () => {
      values.clear();
      alarmAt = null;
    },
    setAlarm: async (at) => {
      alarmAt = at;
    },
    deleteAlarm: async () => {
      alarmAt = null;
    },
  };
  return { storage, values, alarm: () => alarmAt };
}

export function attachCardNamespace(env: Partial<Pick<Env, "SESSION_CARD">>, clock?: () => number) {
  const cards = new Map<
    string,
    ReturnType<typeof createFakeCardStorage> & { core: SessionCardCore }
  >();
  const cardFor = (sessionId: string) => {
    let entry = cards.get(sessionId);
    if (!entry) {
      const fake = createFakeCardStorage();
      entry = { ...fake, core: new SessionCardCore(fake.storage, env as Env, clock) };
      cards.set(sessionId, entry);
    }
    return entry;
  };
  env.SESSION_CARD = {
    idFromName: (name: string) => name as unknown as DurableObjectId,
    get: (id: DurableObjectId) => ({
      fetch: async (_url: string, init?: RequestInit) =>
        Response.json(
          await runCardOp(cardFor(String(id)).core, JSON.parse(String(init?.body)) as CardOp)
        ),
    }),
  } as unknown as DurableObjectNamespace;
  return {
    cardFor,
    /** Fire the alarm the card last armed, as the platform would. */
    runAlarm: (sessionId: string) => cardFor(sessionId).core.alarm(),
  };
}
