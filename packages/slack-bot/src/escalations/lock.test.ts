import { describe, expect, it } from "vitest";
import { EscalationLockDO, LOCK_TTL_MS } from "./lock";

function makeLock() {
  const data = new Map<string, unknown>();
  const storage = {
    get: async (key: string) => data.get(key),
    put: async (key: string, value: unknown) => void data.set(key, value),
    delete: async (key: string) => data.delete(key),
  };
  return new EscalationLockDO({ storage } as unknown as DurableObjectState);
}

const call = (lock: EscalationLockDO, path: string) =>
  lock.fetch(new Request(`https://lock/${path}`, { method: "POST" }));

describe("EscalationLockDO", () => {
  it("grants the lock once, until released", async () => {
    const lock = makeLock();
    expect((await call(lock, "acquire")).status).toBe(200);
    expect((await call(lock, "acquire")).status).toBe(409);
    await call(lock, "release");
    expect((await call(lock, "acquire")).status).toBe(200);
  });

  it("lets a lock lapse after its ttl", async () => {
    const lock = makeLock();
    const now = Date.now();
    await call(lock, "acquire");
    const realNow = Date.now;
    Date.now = () => now + LOCK_TTL_MS + 1;
    try {
      expect((await call(lock, "acquire")).status).toBe(200);
    } finally {
      Date.now = realNow;
    }
  });
});
