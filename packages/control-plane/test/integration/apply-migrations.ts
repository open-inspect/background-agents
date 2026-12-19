import { env } from "cloudflare:test";
import { connectNoopProvider } from "./connected-providers";

const alreadyMigrated = await env.DB.prepare(
  `SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'd1_migrations'`
).first();

if (!alreadyMigrated) {
  await env.DB.prepare(env.TEST_DB_SNAPSHOT).run();
}

await connectNoopProvider();
