import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BaseSnapshotInUseError,
  cleanup,
  CleanupDeletionError,
  planCleanup,
  validatePolicy,
  managedNamePattern,
} from "./lib/base-snapshot-retention.ts";
import { createSnapshotClient, DaytonaBaseSnapshotClient } from "./lib/base-snapshot-client.ts";

const name = (i) => `openinspect-base-${i.toString(16).padStart(16, "0")}`;
const NOW_MS = Date.UTC(2026, 9, 15);
const DAY_MS = 24 * 60 * 60 * 1000;
const policy = {
  provider: "vercel",
  protectedReferences: [name(0)],
  keepLatest: 1,
  minAgeMs: DAY_MS,
};
const artifact = (i, fields = {}) => ({
  id: `snap-${i}`,
  name: name(i),
  createdAtMs: NOW_MS - (30 - i) * DAY_MS,
  ready: true,
  terminal: true,
  ...fields,
});

test("retention preserves explicit IDs/names, newest successful builds, recent use, and uncertain artifacts", () => {
  const inventory = [
    artifact(0),
    artifact(1),
    artifact(2, { lastUsedAtMs: NOW_MS - 1 }),
    artifact(3, { terminal: false, ready: false }),
    artifact(4, { createdAtMs: NaN }),
    artifact(5, { lastUsedAtMs: NaN }),
    artifact(6, { createdAtMs: NOW_MS - 1 }),
    artifact(7, { name: "openinspect-repo-image-0123456789abcdef" }),
    artifact(8, { ready: false }),
    artifact(9),
  ];
  const plan = planCleanup(
    inventory,
    { ...policy, protectedReferences: [name(0), "snap-1"] },
    NOW_MS
  );
  assert.deepEqual(
    plan.delete.map((item) => item.id),
    ["snap-8", "snap-9"]
  );
  assert.deepEqual(
    plan.keep.map((item) => item.reason),
    ["protected", "protected", "recent", "not-terminal", "unknown-age", "unknown-age", "newest"]
  );
});

test("default policy retains five newest builds plus protected references", () => {
  const inventory = Array.from({ length: 10 }, (_, i) => artifact(i));
  const plan = planCleanup(
    inventory,
    { provider: "vercel", protectedReferences: [name(0)] },
    NOW_MS
  );
  assert.equal(plan.keep.length, 6);
  assert.equal(plan.delete.length, 4);
});

test("policy requires a positive retention count and explicit protection", () => {
  for (const invalid of [
    null,
    [],
    "vercel",
    { ...policy, provider: "modal" },
    { ...policy, keepLatest: "5" },
    { ...policy, keepLatest: 0 },
    { ...policy, keepLatest: 1.5 },
    { ...policy, minAgeMs: -1 },
    { ...policy, minAgeMs: "0" },
    { ...policy, protectedReferences: [1] },
    { ...policy, protectedReferences: [] },
    { ...policy, protectedReferences: [""] },
    { ...policy, provider: "daytona" },
    { ...policy, prefix: "openinspect.*" },
  ])
    assert.throws(() => validatePolicy(invalid));
});

test("managed name matching excludes sessions, manual names, and other prefixes", () => {
  const policies = [
    [{ provider: "vercel", prefix: "openinspect-base" }, "openinspect-base-0123456789abcdef"],
    [{ provider: "daytona", prefix: "my-base" }, "my-base-0123456789abcdef"],
  ];
  for (const [scope, managed] of policies) {
    const pattern = managedNamePattern(scope);
    assert.equal(pattern.test(managed), true);
    for (const other of [
      `${managed}-verify`,
      `${managed}-123`,
      "openinspect-session",
      "my-base-manual",
      // Built by a release that ran on Daytona v0, and listed on v2 as well.
      "my-base-m2-0123456789abcdef",
    ]) {
      assert.equal(pattern.test(other), false);
    }
  }
});

test("padded protections abort preview and apply even when another protection matches", async () => {
  for (const reference of [` ${name(1)}`, `${name(1)} `, "\tsnap-1\n"]) {
    for (const apply of [false, true]) {
      const deleted = [];
      await assert.rejects(
        cleanup(
          {
            list: async () => [artifact(0), artifact(1), artifact(2)],
            delete: async (snapshot) => deleted.push(snapshot),
          },
          { ...policy, protectedReferences: [name(0), reference] },
          { apply, nowMs: NOW_MS }
        ),
        /policy.protectedReferences/
      );
      assert.deepEqual(deleted, []);
    }
  }
});

test("mismatched protection and duplicate IDs abort before any deletion", async () => {
  for (const inventory of [
    [artifact(1), artifact(2)],
    [artifact(0), artifact(0)],
  ]) {
    const deleted = [];
    await assert.rejects(
      cleanup({ list: async () => inventory, delete: async (item) => deleted.push(item) }, policy, {
        apply: true,
      })
    );
    assert.deepEqual(deleted, []);
  }
});

test("inventory failure prevents deletion and delete failure stops the batch", async () => {
  let deletes = 0;
  await assert.rejects(
    cleanup(
      {
        list: async () => {
          throw new Error("incomplete list");
        },
        delete: async () => deletes++,
      },
      policy,
      { apply: true }
    ),
    /incomplete list/
  );
  assert.equal(deletes, 0);
  await assert.rejects(
    cleanup(
      {
        list: async () => [artifact(0), artifact(1), artifact(2), artifact(3)],
        delete: async () => {
          deletes++;
          throw new Error("provider failure");
        },
      },
      policy,
      { apply: true }
    ),
    /provider failure/
  );
  assert.equal(deletes, 1);
});

test("a mid-batch delete failure reports completed and remaining deletions", async () => {
  const attempted = [];
  const failure = cleanup(
    {
      list: async () => Array.from({ length: 5 }, (_, i) => artifact(i)),
      delete: async (snapshot) => {
        attempted.push(snapshot.id);
        if (snapshot.id === "snap-2") throw new Error("provider failure");
      },
    },
    policy,
    { apply: true, nowMs: NOW_MS }
  );
  await assert.rejects(failure, (error) => {
    assert.ok(error instanceof CleanupDeletionError);
    assert.match(error.message, new RegExp(`snap-2 \\(${name(2)}\\).*1 of 3.*provider failure`));
    assert.deepEqual(error.report.deleted, [{ id: "snap-1", name: name(1) }]);
    assert.deepEqual(error.report.failed, { id: "snap-2", name: name(2) });
    assert.deepEqual(
      error.report.remaining.map((item) => item.id),
      ["snap-2", "snap-3"]
    );
    return true;
  });
  assert.deepEqual(attempted, ["snap-1", "snap-2"]);
});

test("an artifact that a sandbox still uses is reported and does not stop the batch", async () => {
  const result = await cleanup(
    {
      list: async () => Array.from({ length: 5 }, (_, i) => artifact(i)),
      delete: async (snapshot) => {
        if (snapshot.id === "snap-1") throw new BaseSnapshotInUseError(new Error("in use"));
      },
    },
    policy,
    { apply: true, nowMs: NOW_MS }
  );
  assert.deepEqual(result.inUse, [{ id: "snap-1", name: name(1) }]);
  assert.deepEqual(
    result.deleted.map((item) => item.id),
    ["snap-2", "snap-3"]
  );
});

test("every protected managed name must resolve before preview or deletion", async () => {
  for (const [provider, prefix, baseName] of [
    ["vercel", "openinspect-base", (i) => `openinspect-base-${i.toString(16).padStart(16, "0")}`],
    ["daytona", "my-base", (i) => `my-base-${i.toString(16).padStart(16, "0")}`],
  ]) {
    const config = {
      ...policy,
      provider,
      prefix,
      protectedReferences: [baseName(0), baseName(11)],
    };
    const inventory = [0, 1, 2].map((i) => artifact(i, { name: baseName(i) }));
    for (const items of [inventory, []]) {
      for (const apply of [false, true]) {
        const deleted = [];
        await assert.rejects(
          cleanup({ list: async () => items, delete: async (item) => deleted.push(item) }, config, {
            apply,
            nowMs: NOW_MS,
          }),
          new RegExp(
            `Protected references match no managed snapshot in inventory: .*${baseName(11)}$`
          )
        );
        assert.deepEqual(deleted, []);
      }
    }
  }
});

test("a mistyped protected ID or name aborts preview and apply beside a valid protection", async () => {
  // snap_1 is the intended rollback target; snap_7 is the deployed base.
  const inventory = Array.from({ length: 8 }, (_, i) =>
    artifact(i, { id: `snap_${i}`, createdAtMs: NOW_MS - (40 - i) * DAY_MS })
  );
  const intended = planCleanup(
    inventory,
    { provider: "vercel", protectedReferences: [name(7), "snap_1"] },
    NOW_MS
  );
  assert.deepEqual(
    intended.delete.map((item) => item.id),
    ["snap_0", "snap_2"]
  );
  for (const typo of ["snap_l", name(1).replace(/1$/, "l")]) {
    for (const apply of [false, true]) {
      const deleted = [];
      await assert.rejects(
        cleanup(
          { list: async () => inventory, delete: async (item) => deleted.push(item) },
          { provider: "vercel", protectedReferences: [name(7), typo] },
          { apply, nowMs: NOW_MS }
        ),
        (error) => error.message.endsWith(`in inventory: ${typo}`)
      );
      assert.deepEqual(deleted, []);
    }
  }
});

test("every unmatched protection is listed, including manual and out-of-scope entries", () => {
  assert.throws(
    () =>
      planCleanup(
        [artifact(0), artifact(1), artifact(2)],
        {
          ...policy,
          protectedReferences: [name(0), "manual-base", "another-prefix-000000000000000b"],
        },
        NOW_MS
      ),
    /in inventory: manual-base, another-prefix-000000000000000b$/
  );
});

function mockFetch(handler) {
  const requests = [];
  return {
    requests,
    fetch: async (url, options) => {
      requests.push({ url, ...options });
      const result = await handler(new URL(url), options);
      if (result instanceof Response) return result;
      return new Response(result == null ? null : JSON.stringify(result), {
        status: result == null ? 204 : 200,
      });
    },
  };
}

test("Daytona paginates all images, scopes names, and deletes by immutable ID", async (t) => {
  const prefix = "openinspect-daytona";
  const baseName = (i) => `${prefix}-${i.toString(16).padStart(16, "0")}`;
  const config = validatePolicy({
    ...policy,
    provider: "daytona",
    prefix,
    protectedReferences: [baseName(0)],
  });
  const mock = mockFetch((url, options) => {
    assert.equal(url.origin, "https://api.daytona.com");
    assert.equal(options.headers.Authorization, "Bearer daytona-test");
    if (options.method === "DELETE") {
      assert.equal(url.pathname, "/images/img_1");
      return;
    }
    assert.equal(url.pathname, "/images/search");
    assert.equal(url.searchParams.get("name_prefix"), `${prefix}-`);
    const page = Number(url.searchParams.get("cursor") ?? 0);
    return {
      images: [
        {
          id: `img_${page}`,
          name: baseName(page),
          status: "ready",
          created_at: `2020-01-0${page + 1}T00:00:00Z`,
        },
      ],
      next_cursor: page < 2 ? String(page + 1) : null,
    };
  });
  t.mock.method(globalThis, "fetch", mock.fetch);
  const client = createSnapshotClient(config, { DAYTONA_API_KEY: "daytona-test" });
  const plan = await cleanup(client, config, { apply: true, nowMs: NOW_MS });
  assert.deepEqual(plan.deleted, [{ id: "img_1", name: baseName(1) }]);
  assert.equal(mock.requests.length, 4);
});

test("Vercel resolves managed names and follows sandbox and snapshot cursors with project/team scope", async (t) => {
  const a = "openinspect-base-0000000000000000";
  const b = "openinspect-base-1111111111111111";
  const config = validatePolicy({ ...policy, provider: "vercel", protectedReferences: [a] });
  const mock = mockFetch((url, options) => {
    assert.equal(new Headers(options.headers).get("Authorization"), "Bearer vercel-test");
    if (options.method === "GET") assert.equal(url.searchParams.get("project"), "project-1");
    assert.equal(url.searchParams.get("teamId"), "team-1");
    if (options.method === "DELETE") {
      assert.equal(url.pathname, "/api/v2/sandboxes/snapshots/old%2Fid");
      return;
    }
    const limit = Number(url.searchParams.get("limit"));
    if (limit > 50) return new Response(null, { status: 400 });
    assert.ok(limit >= 1, "both Vercel list endpoints require a positive supported limit");
    const cursor = url.searchParams.get("cursor");
    if (url.pathname === "/api/v2/sandboxes") {
      assert.equal(url.searchParams.get("namePrefix"), "openinspect-base-");
      assert.equal(url.searchParams.get("sortBy"), "name");
      return {
        sandboxes: (cursor ? [b, `${a}-verify`] : [a]).map((name) => ({
          name,
          currentSessionId: "session",
          createdAt: 1,
          status: "stopped",
        })),
        pagination: { next: cursor ? null : "sandbox-page2" },
      };
    }
    assert.equal(url.pathname, "/api/v2/sandboxes/snapshots");
    const base = url.searchParams.get("name");
    const id = base === a ? "protected" : cursor ? "latest" : "old/id";
    return {
      snapshots: [
        {
          id,
          sourceSessionId: "session",
          sizeBytes: 1,
          updatedAt: 200,
          status: "created",
          createdAt: cursor ? 200 : 100,
        },
      ],
      pagination: { next: base === b && !cursor ? "snapshot-page2" : null },
    };
  });
  t.mock.method(globalThis, "fetch", mock.fetch);
  const client = createSnapshotClient(config, {
    VERCEL_TOKEN: "vercel-test",
    VERCEL_PROJECT_ID: "project-1",
    VERCEL_TEAM_ID: "team-1",
    VERCEL_SANDBOX_API_BASE_URL: "https://vercel.test/api",
  });
  const result = await cleanup(client, config, { apply: true, nowMs: NOW_MS });
  assert.deepEqual(result.deleted, [{ id: "old/id", name: b }]);
  assert.equal(mock.requests.length, 6);
});

test("Vercel prefix discovery sorts by name", async (t) => {
  const config = validatePolicy({ ...policy, provider: "vercel" });
  const mock = mockFetch((url) => {
    assert.equal(url.pathname, "/api/v2/sandboxes");
    assert.equal(url.searchParams.get("namePrefix"), "openinspect-base-");
    if (url.searchParams.get("sortBy") !== "name") return new Response(null, { status: 400 });
    return { sandboxes: [], pagination: { next: null } };
  });
  t.mock.method(globalThis, "fetch", mock.fetch);
  const client = createSnapshotClient(config, {
    VERCEL_TOKEN: "test",
    VERCEL_PROJECT_ID: "project",
  });
  assert.deepEqual(await client.list(), []);
});

test("malformed or repeated pagination cannot authorize partial cleanup", async (t) => {
  const config = validatePolicy({ ...policy, provider: "vercel" });
  for (const payload of [{ sandboxes: [] }, { sandboxes: [], pagination: { next: "repeated" } }]) {
    const mock = mockFetch(() => payload);
    t.mock.method(globalThis, "fetch", mock.fetch);
    const client = createSnapshotClient(config, {
      VERCEL_TOKEN: "test",
      VERCEL_PROJECT_ID: "project",
    });
    await assert.rejects(cleanup(client, config, { apply: true }), /pagination|invalid.*response/i);
    assert.equal(
      mock.requests.some((request) => request.method === "DELETE"),
      false
    );
  }
});

test("HTTP errors abort inventory, 404 deletion is idempotent, and credentials are not echoed", async (t) => {
  const config = validatePolicy(policy);
  for (const status of [401, 500]) {
    t.mock.method(globalThis, "fetch", async () => new Response("secret", { status }));
    const client = createSnapshotClient(
      { ...config, provider: "daytona" },
      { DAYTONA_API_KEY: "secret" }
    );
    await assert.rejects(
      client.list(),
      (error) => error.message.includes(String(status)) && !error.message.includes("secret")
    );
  }
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 404 }));
  for (const [scope, env] of [
    [
      { ...config, provider: "vercel" },
      { VERCEL_TOKEN: "secret", VERCEL_PROJECT_ID: "project" },
    ],
    [{ ...config, provider: "daytona" }, { DAYTONA_API_KEY: "secret" }],
  ]) {
    await createSnapshotClient(scope, env).delete({ id: "already-gone", name: "already-gone" });
  }
});

test("typed adapters preserve uncertain metadata and normalize only provider readiness", async () => {
  const daytona = new DaytonaBaseSnapshotClient(
    {
      searchImages: async () => [
        { id: "a", name: name(0), status: "ready", created_at: "2020-01-01T00:00:00Z" },
        { id: "b", name: name(1), status: "building" },
        { id: "c", name: name(2), status: "failed" },
      ],
      deleteImage: async () => {},
    },
    policy
  );
  const inventory = await daytona.list();
  assert.deepEqual(
    inventory.map(({ ready, terminal }) => [ready, terminal]),
    [
      [true, true],
      [false, false],
      [false, true],
    ]
  );
  assert.ok(Number.isNaN(inventory[1].createdAtMs));
});

test("clients reject missing credentials and insecure non-local URLs", () => {
  assert.throws(() => createSnapshotClient(policy, {}), /VERCEL_TOKEN/);
  assert.throws(
    () =>
      createSnapshotClient(policy, {
        VERCEL_TOKEN: "test",
        VERCEL_PROJECT_ID: "project",
        VERCEL_SANDBOX_API_BASE_URL: "http://provider.example/api",
      }),
    /HTTPS/
  );
  assert.throws(
    () =>
      createSnapshotClient(
        { ...policy, provider: "daytona" },
        { DAYTONA_API_KEY: "test", DAYTONA_API_URL: "https://app.daytona.io/api" }
      ),
    /upgrade-from-daytona-v0/
  );
});

const daytonaPrefix = "openinspect-daytona";
const daytonaName = (i) => `${daytonaPrefix}-${i.toString(16).padStart(16, "0")}`;

/** Serves `count` accumulated Daytona base images, three per inventory page. */
async function serveDaytonaImages(t, count, { failDeleteId, inUseId } = {}) {
  const images = Array.from({ length: count }, (_, i) => ({
    id: `img_${i}`,
    name: daytonaName(i),
    created_at: new Date(Date.UTC(2020, 0, i + 1)).toISOString(),
    status: "ready",
  }));
  const deleted = [];
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer test-token");
    const url = new URL(req.url, "http://localhost");
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && url.pathname === "/images/search") {
      const start = Number(url.searchParams.get("cursor") ?? 0);
      const next = start + 3;
      res.end(
        JSON.stringify({
          images: images.slice(start, next),
          next_cursor: next < images.length ? String(next) : null,
        })
      );
    } else if (req.method === "DELETE" && url.pathname.startsWith("/images/")) {
      const reference = decodeURIComponent(url.pathname.split("/").at(-1));
      if (reference === failDeleteId) {
        res.writeHead(500).end("provider failure");
        return;
      }
      if (reference === inUseId) {
        res.writeHead(409);
        res.end(JSON.stringify({ code: "CONFLICT", message: "1 sandbox still references it" }));
        return;
      }
      deleted.push(reference);
      const index = images.findIndex((image) => image.id === reference);
      if (index !== -1) images.splice(index, 1);
      res.writeHead(204).end();
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { images, deleted, apiUrl: `http://127.0.0.1:${server.address().port}` };
}

async function writePolicy(t, policy) {
  const directory = await mkdtemp(join(tmpdir(), "base-retention-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const policyPath = join(directory, "policy.json");
  await writeFile(policyPath, JSON.stringify(policy));
  return policyPath;
}

async function runCli(apiUrl, args) {
  // The CLI calls Daytona Cloud and nothing else, so its requests are sent to the stand-in here.
  const redirect = `const send = fetch;
    globalThis.fetch = (url, init) => send(url.replace("https://api.daytona.com", "${apiUrl}"), init);`;
  const preload = `data:text/javascript,${encodeURIComponent(redirect)}`;
  const cli = ["--import", preload, "dist/cleanup-base-snapshots.mjs", ...args];
  const child = spawn(process.execPath, cli, {
    env: { ...process.env, DAYTONA_API_KEY: "test-token", DAYTONA_API_URL: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (data) => (stdout += data));
  child.stderr.on("data", (data) => (stderr += data));
  const status = await new Promise((resolve) => child.on("close", resolve));
  return { status, stdout, stderr };
}

test("cleanup bounds accumulated base snapshots while preserving the deployed base", async (t) => {
  // Ten distinct source builds have left ten immutable artifacts in the provider.
  const { images, deleted, apiUrl } = await serveDaytonaImages(t, 10, { inUseId: "img_3" });
  const policyPath = await writePolicy(t, {
    provider: "daytona",
    prefix: daytonaPrefix,
    protectedReferences: [daytonaName(0)],
    keepLatest: 2,
    minAgeMs: 0,
  });
  async function run(args) {
    const { status, stdout, stderr } = await runCli(apiUrl, args);
    assert.equal(status, 0, stderr);
    return JSON.parse(stdout);
  }

  const preview = await run(["--policy", policyPath]);
  assert.equal(preview.delete.length, 7);
  assert.deepEqual(deleted, [], "preview must not delete images");
  const result = await run(["--policy", policyPath, "--apply"]);
  assert.deepEqual(result.inUse, [{ id: "img_3", name: daytonaName(3) }]);
  assert.deepEqual(new Set(deleted), new Set([1, 2, 4, 5, 6, 7].map((i) => `img_${i}`)));
  assert.deepEqual(
    images.map((image) => image.name),
    [0, 3, 8, 9].map(daytonaName)
  );
});

test("the CLI names completed and remaining deletions when a delete fails", async (t) => {
  const { deleted, apiUrl } = await serveDaytonaImages(t, 5, { failDeleteId: "img_2" });
  const policyPath = await writePolicy(t, {
    provider: "daytona",
    prefix: daytonaPrefix,
    protectedReferences: [daytonaName(0)],
    keepLatest: 1,
    minAgeMs: 0,
  });
  const { status, stdout, stderr } = await runCli(apiUrl, ["--policy", policyPath, "--apply"]);
  assert.equal(status, 1);
  assert.deepEqual(deleted, ["img_1"]);
  const report = JSON.parse(stdout);
  assert.deepEqual(report.deleted, [{ id: "img_1", name: daytonaName(1) }]);
  assert.deepEqual(report.failed, { id: "img_2", name: daytonaName(2) });
  assert.deepEqual(
    report.remaining.map((item) => item.id),
    ["img_2", "img_3"]
  );
  assert.match(stderr, /Deleting img_2 .* failed after 1 of 3 planned deletions/);
});
