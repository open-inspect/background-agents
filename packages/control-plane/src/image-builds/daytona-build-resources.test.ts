/**
 * Unit tests for DaytonaImageBuildResources.
 *
 * Tests the source sandbox an image build runs in and the image captured
 * from it: the dormant create, the stdin launch, ownership-verified deletes,
 * and the polls that observe each of those to completion.
 */

import { webcrypto } from "node:crypto";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import {
  DaytonaImageBuildResources,
  type DaytonaImageBuildResourcesConfig,
} from "./daytona-build-resources";
import {
  DaytonaNotFoundError,
  DaytonaApiError,
  type DaytonaRestClient,
  type DaytonaSandboxResponse,
  type DaytonaCreateSandboxParams,
  type DaytonaImageResponse,
  type DaytonaProcessExit,
  type DaytonaToolboxTarget,
  type DaytonaRestConfig,
} from "../sandbox/daytona-rest-client";

const defaultRestConfig: DaytonaRestConfig = {
  apiUrl: "https://daytona.test",
  apiKey: "test-api-key",
  baseSnapshot: "base-image-v1",
};

const defaultResourcesConfig: DaytonaImageBuildResourcesConfig = { scmProvider: "github" };

const BUILD_ID = "imgb-acme-web-1757000000000-ab12";

const SOURCE_ID = "sbx_build-1";

const ownLabels = {
  openinspect_framework: "open-inspect",
  openinspect_kind: "environment-image-build",
  openinspect_build_id: BUILD_ID,
};

/** A client mock with the toolbox and image surface a build exercises. */
function createBuildClient(overrides: Record<string, unknown> = {}) {
  const config = { ...defaultRestConfig };
  return {
    config,
    requireBaseSnapshot: vi.fn(() => config.baseSnapshot as string),
    createSandbox: vi.fn(
      async (_params: DaytonaCreateSandboxParams): Promise<DaytonaSandboxResponse> => ({
        id: SOURCE_ID,
        status: "queued",
      })
    ),
    getSandbox: vi.fn(async (_id: string): Promise<DaytonaSandboxResponse> => ({
      id: SOURCE_ID,
      status: "running",
      labels: ownLabels,
      toolbox_proxy_url: "https://toolbox.test/toolbox",
    })),
    findSandboxesByLabels: vi.fn(async (): Promise<DaytonaSandboxResponse[]> => [
      { id: SOURCE_ID, status: "assigned" },
    ]),
    deleteSandbox: vi.fn(async () => undefined),
    startProcess: vi.fn(async (_target: DaytonaToolboxTarget, _command: string) => ({
      id: "p_1",
    })),
    writeProcessInput: vi.fn(
      async (_target: DaytonaToolboxTarget, _processId: string, _input: string) => undefined
    ),
    waitForProcess: vi.fn(async (): Promise<DaytonaProcessExit> => ({})),
    captureImage: vi.fn(async () => undefined),
    searchImages: vi.fn(async (): Promise<DaytonaImageResponse[]> => [
      { id: "img_1", name: "oi-image-abc", status: "ready" },
    ]),
    getImage: vi.fn(async (): Promise<DaytonaImageResponse> => ({
      id: "img_1",
      name: "oi-image-abc",
      status: "ready",
    })),
    deleteImage: vi.fn(async () => undefined),
    ...overrides,
  };
}

function buildTriggerConfig(overrides: Record<string, unknown> = {}) {
  return {
    buildId: BUILD_ID,
    scopeKind: "repo" as const,
    scopeId: "acme/web",
    repositories: [
      { repoOwner: "acme", repoName: "web", baseBranch: "main" },
      { repoOwner: "acme", repoName: "api", baseBranch: "develop" },
    ],
    callbackUrl: "https://worker.test/image-builds/build-complete",
    failureCallbackUrl: "https://worker.test/image-builds/build-failed",
    callbackToken: "b".repeat(64),
    userEnvVars: { SCOPE_SECRET: "scope-value" },
    cloneToken: "clone-token-1",
    buildExecutionTimeoutSeconds: 1800,
    providerSessionTimeoutSeconds: 2400,
    onProviderSessionCreated: vi.fn(async () => undefined),
    correlation: { request_id: "request-1", trace_id: "trace-1" },
    ...overrides,
  };
}

function buildResources(client: ReturnType<typeof createBuildClient>) {
  return new DaytonaImageBuildResources(
    client as unknown as DaytonaRestClient,
    defaultResourcesConfig
  );
}

/** Longer than any single lifecycle budget these flows wait out. */
const PROVIDER_TEST_CLOCK_MS = 180_000;
const TEST_CLOCK_SLICES = 40;

/**
 * Drive a call that paces itself to completion. Every lifecycle flow
 * polls, so the test clock — not wall time — is what these assertions run on.
 *
 * The clock is advanced in slices until the call settles, because a flow
 * arms its next wait only after asynchronous provider work completes: a
 * single advance can finish before the timer it was meant to fire exists.
 */
async function complete<T>(operation: Promise<T>): Promise<T> {
  let done = false;
  const settled = operation.then(
    (value) => {
      done = true;
      return { ok: true as const, value };
    },
    (error: unknown) => {
      done = true;
      return { ok: false as const, error };
    }
  );
  for (let slice = 0; slice < TEST_CLOCK_SLICES && !done; slice += 1) {
    await vi.advanceTimersByTimeAsync(PROVIDER_TEST_CLOCK_MS / TEST_CLOCK_SLICES);
  }
  const result = await settled;
  if (!result.ok) throw result.error;
  return result.value;
}
describe("DaytonaImageBuildResources", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Resource-name hashing is covered by daytona-rest-client.test.ts. Keep
    // these lifecycle tests independent of WebCrypto worker scheduling so a
    // loaded CI runner cannot strand the fake-clock driver behind a digest.
    vi.spyOn(webcrypto.subtle, "digest").mockResolvedValue(new Uint8Array(32).buffer);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("creates a dormant source carrying nothing secret, then binds before launching", async () => {
    const client = createBuildClient();
    const config = buildTriggerConfig();
    const order: string[] = [];
    config.onProviderSessionCreated.mockImplementation(async () => {
      order.push("bind");
    });
    client.startProcess.mockImplementation(async () => {
      order.push("launch");
      return { id: "p_1" };
    });

    await complete(buildResources(client).triggerImageBuild(config));

    const params = client.createSandbox.mock.calls[0][0];
    expect(params.env).toEqual({ OI_DEFERRED_START: "true", PYTHONUNBUFFERED: "1" });
    expect(JSON.stringify(params)).not.toContain(config.callbackToken);
    expect(JSON.stringify(params)).not.toContain("clone-token-1");
    expect(JSON.stringify(params)).not.toContain("scope-value");
    expect(params.name).toMatch(/^oi-source-[0-9a-f]{24}$/);
    expect(params.idempotency_key).toBe(params.name);
    expect(params.labels).toMatchObject(ownLabels);
    expect(params).toMatchObject({
      image: "base-image-v1",
      memory_mib: 2048,
      create_timeout_seconds: 180,
      // Captured while it runs, so it never has to survive a stop. No idle
      // expiry during a long quiet setup hook, and a hard lifetime that
      // outlives the execution budget.
      persistent: false,
      lifecycle_policy: {
        timeout_seconds: 2400,
        on_timeout: "delete",
        idle_expiry_seconds: -1,
        wake_on_request: false,
      },
    });

    expect(order).toEqual(["bind", "launch"]);
    expect(config.onProviderSessionCreated).toHaveBeenCalledWith(SOURCE_ID);
  });

  it("sizes and places the source like the scope's sessions", async () => {
    const client = createBuildClient();
    client.config.target = "eu";

    await complete(
      buildResources(client).triggerImageBuild(
        buildTriggerConfig({ resources: { cpuCores: 4, memoryMib: 8192 } })
      )
    );

    expect(client.createSandbox.mock.calls[0][0]).toMatchObject({
      cpu: 4,
      memory_mib: 8192,
      region_id: "eu",
    });
  });

  it("launches once, with the whole context on stdin and none of it on the command line", async () => {
    const client = createBuildClient();
    const config = buildTriggerConfig();

    await complete(buildResources(client).triggerImageBuild(config));

    expect(client.startProcess).toHaveBeenCalledTimes(1);
    expect(client.writeProcessInput).toHaveBeenCalledTimes(1);
    const [target, command] = client.startProcess.mock.calls[0];
    expect(target).toEqual({ sandboxId: SOURCE_ID, baseUrl: "https://toolbox.test/toolbox" });
    // The output of a setup hook stays in memory, where a capture cannot
    // copy it into the image.
    expect(command).toBe(
      "exec python -m sandbox_runtime.entrypoint --image-build-context-stdin-v1 > /run/oi-image-build.log 2>&1"
    );

    expect(client.writeProcessInput.mock.calls[0].slice(0, 2)).toEqual([target, "p_1"]);
    const input = client.writeProcessInput.mock.calls[0][2];
    expect(input.endsWith("\n")).toBe(true);
    expect(JSON.parse(input)).toEqual({
      version: 1,
      build_id: BUILD_ID,
      provider_session_id: SOURCE_ID,
      sandbox_id: "build-env-acme/web",
      callback_url: config.callbackUrl,
      failure_callback_url: config.failureCallbackUrl,
      callback_token: config.callbackToken,
      execution_timeout_seconds: 1800,
      repositories: [
        { repo_owner: "acme", repo_name: "web", branch: "main" },
        { repo_owner: "acme", repo_name: "api", branch: "develop" },
      ],
      clone: { host: "github.com", username: "x-access-token", token: "clone-token-1" },
      env: { SCOPE_SECRET: "scope-value" },
    });
  });

  it("sends clone identity without a token when none could be brokered", async () => {
    const client = createBuildClient();

    await complete(
      buildResources(client).triggerImageBuild(buildTriggerConfig({ cloneToken: undefined }))
    );

    expect(JSON.parse(client.writeProcessInput.mock.calls[0][2]).clone).toEqual({
      host: "github.com",
      username: "x-access-token",
    });
  });

  it.each([
    ["the bind", "onProviderSessionCreated"],
    ["the launch", "startProcess"],
    ["the context write", "writeProcessInput"],
  ])("leaves failure cleanup to the workflow when %s fails", async (_name, failing) => {
    const client = createBuildClient();
    const config = buildTriggerConfig();
    const failure = new Error("provider refused");
    if (failing === "onProviderSessionCreated") {
      config.onProviderSessionCreated.mockRejectedValue(failure);
    } else {
      (client as unknown as Record<string, ReturnType<typeof vi.fn>>)[failing].mockRejectedValue(
        failure
      );
    }

    await expect(complete(buildResources(client).triggerImageBuild(config))).rejects.toThrow();

    expect(client.deleteSandbox).not.toHaveBeenCalled();
  });

  it("launches nothing in a source that found no capacity", async () => {
    const client = createBuildClient({
      getSandbox: vi.fn(async () => ({
        id: SOURCE_ID,
        status: "failed",
        error: "queue_timed_out",
      })),
    });
    const config = buildTriggerConfig();

    await expect(complete(buildResources(client).triggerImageBuild(config))).rejects.toThrow(
      /no free capacity/
    );
    // It is bound already, so the workflow deletes it with the failed build.
    expect(config.onProviderSessionCreated).toHaveBeenCalledWith(SOURCE_ID);
    expect(client.startProcess).not.toHaveBeenCalled();
  });

  it("fails the trigger when the launcher has already refused its context", async () => {
    const client = createBuildClient({
      waitForProcess: vi.fn(async () => ({ exitCode: 1 })),
    });

    await expect(
      complete(buildResources(client).triggerImageBuild(buildTriggerConfig()))
    ).rejects.toThrow(/exited 1/);
    expect(client.deleteSandbox).not.toHaveBeenCalled();
  });

  it("refuses to bind a provider id it would not address safely", async () => {
    const client = createBuildClient({
      createSandbox: vi.fn(async () => ({ id: "sandbox id/../etc", status: "pending" })),
    });
    const config = buildTriggerConfig();

    await expect(complete(buildResources(client).triggerImageBuild(config))).rejects.toThrow(
      /Unsafe/
    );
    expect(config.onProviderSessionCreated).not.toHaveBeenCalled();
  });

  it("asks again for a capture the source is not ready for, and for one that got lost", async () => {
    const client = createBuildClient();
    client.captureImage
      .mockRejectedValueOnce(new DaytonaApiError("disk", 409, "DISK_NOT_READY"))
      .mockRejectedValueOnce(new DaytonaApiError("starting", 409, "SANDBOX_TRANSITION_IN_PROGRESS"))
      .mockRejectedValueOnce(new DaytonaApiError("bad gateway", 502))
      .mockRejectedValueOnce(new DaytonaApiError("name is taken", 409, "IMAGE_NAME_TAKEN"));

    // The lost request got through: image names are unique, and only this
    // build asks for this one.
    await expect(
      complete(buildResources(client).captureBuildImage(SOURCE_ID, "oi-image-abc"))
    ).resolves.toBeUndefined();
    expect(client.captureImage).toHaveBeenCalledTimes(4);
  });

  it("keeps an unanswered capture in doubt when a repeat is refused", async () => {
    const client = createBuildClient();
    const lost = new DaytonaApiError("bad gateway", 502);
    client.captureImage
      .mockRejectedValueOnce(lost)
      .mockRejectedValueOnce(new DaytonaApiError("too many images", 429, "LIMIT_EXCEEDED"));

    // The adapter looks for the image after a lost answer, but not after a refusal.
    await expect(
      complete(buildResources(client).captureBuildImage(SOURCE_ID, "oi-image-abc"))
    ).rejects.toBe(lost);
  });

  it("gives up on a capture that stays impossible", async () => {
    const refused = createBuildClient({
      captureImage: vi.fn(async () => {
        throw new DaytonaApiError("not running", 409, "CONFLICT");
      }),
    });
    await expect(
      complete(buildResources(refused).captureBuildImage(SOURCE_ID, "oi-image-abc"))
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(refused.captureImage).toHaveBeenCalledTimes(1);

    const neverReady = createBuildClient({
      captureImage: vi.fn(async () => {
        throw new DaytonaApiError("disk", 409, "DISK_NOT_READY");
      }),
    });
    await expect(
      complete(buildResources(neverReady).captureBuildImage(SOURCE_ID, "oi-image-abc"))
    ).rejects.toMatchObject({ code: "DISK_NOT_READY" });
  });

  it("finds a build's image by its name and its source", async () => {
    const client = createBuildClient();

    await expect(
      buildResources(client).findBuildImage("oi-image-abc", SOURCE_ID)
    ).resolves.toMatchObject({ id: "img_1" });
    expect(client.searchImages).toHaveBeenCalledWith(
      { name: "oi-image-abc", sandbox_id: SOURCE_ID },
      undefined
    );

    const none = createBuildClient({ searchImages: vi.fn(async () => []) });
    await expect(
      buildResources(none).findBuildImage("oi-image-abc", SOURCE_ID)
    ).resolves.toBeNull();
  });

  // v2 answers a v0 id with 400, which would keep the row's obligation forever.
  it("knows that a build from Daytona v0 has no image on v2", async () => {
    const client = createBuildClient();

    await expect(
      buildResources(client).findBuildImage("oi-image-abc", "b47eac87-8ed2-43d0-bda9-6ce10bbf6e20")
    ).resolves.toBeNull();
    expect(client.searchImages).not.toHaveBeenCalled();
  });

  it("verifies build ownership before deleting a source", async () => {
    const client = createBuildClient({
      getSandbox: vi.fn(async () => ({
        id: SOURCE_ID,
        status: "running",
        labels: { openinspect_kind: "environment-image-build", openinspect_build_id: "other" },
      })),
    });

    await expect(
      complete(buildResources(client).deleteBuildSandbox(SOURCE_ID, BUILD_ID))
    ).rejects.toThrow(/ownership labels/);
    expect(client.deleteSandbox).not.toHaveBeenCalled();
  });

  it("observes a source deletion to completion", async () => {
    const client = createBuildClient({
      getSandbox: vi
        .fn()
        .mockResolvedValueOnce({ id: SOURCE_ID, status: "running", labels: ownLabels })
        .mockResolvedValueOnce({ id: SOURCE_ID, status: "deleting" })
        .mockResolvedValue({ id: SOURCE_ID, status: "deleted" }),
    });

    await expect(
      complete(buildResources(client).deleteBuildSandbox(SOURCE_ID, BUILD_ID))
    ).resolves.toBeUndefined();
    expect(client.deleteSandbox).toHaveBeenCalledExactlyOnceWith(SOURCE_ID, undefined);
    expect(client.getSandbox).toHaveBeenCalledTimes(3);
  });

  it.each([
    ["is not found", new DaytonaNotFoundError("gone")],
    ["is still readable as deleted", { id: SOURCE_ID, status: "deleted" }],
  ])("has nothing to delete when the source %s", async (_case, read) => {
    const client = createBuildClient({
      getSandbox: vi.fn(async () => {
        if (read instanceof Error) throw read;
        return read;
      }),
    });

    await expect(
      complete(buildResources(client).deleteBuildSandbox(SOURCE_ID, BUILD_ID))
    ).resolves.toBeUndefined();
    expect(client.deleteSandbox).not.toHaveBeenCalled();
  });

  it("keeps the cleanup obligation while a source is still being deleted", async () => {
    const client = createBuildClient({
      getSandbox: vi.fn(async () => ({ id: SOURCE_ID, status: "deleting", labels: ownLabels })),
    });

    await expect(
      complete(buildResources(client).deleteBuildSandbox(SOURCE_ID, BUILD_ID))
    ).rejects.toMatchObject({ name: "SandboxProviderError", errorType: "transient" });
  });

  it("recovers a source by its labels, as it is now rather than as the index lists it", async () => {
    const mine = createBuildClient();
    await expect(buildResources(mine).findBuildSandbox(BUILD_ID)).resolves.toMatchObject({
      id: SOURCE_ID,
      status: "running",
    });
    expect(mine.findSandboxesByLabels).toHaveBeenCalledWith(ownLabels, undefined);

    const gone = createBuildClient({
      getSandbox: vi.fn(async () => ({ id: SOURCE_ID, status: "deleted" })),
    });
    await expect(buildResources(gone).findBuildSandbox(BUILD_ID)).resolves.toBeNull();

    const absent = createBuildClient({ findSandboxesByLabels: vi.fn(async () => []) });
    await expect(buildResources(absent).findBuildSandbox(BUILD_ID)).resolves.toBeNull();
  });

  it("deletes a captured image by its immutable id", async () => {
    const client = createBuildClient();

    await buildResources(client).deleteProviderImage("img_1");

    expect(client.deleteImage).toHaveBeenCalledExactlyOnceWith("img_1", undefined);
  });

  it("has nothing to delete when the image is gone", async () => {
    const client = createBuildClient({
      getImage: vi.fn(async () => {
        throw new DaytonaNotFoundError("gone");
      }),
    });

    await expect(buildResources(client).deleteProviderImage("img_1")).resolves.toBeUndefined();
    expect(client.deleteImage).not.toHaveBeenCalled();
  });

  it.each(["base-image-v1", "img_1"])(
    "never deletes the configured base image (%s)",
    async (id) => {
      const client = createBuildClient({
        getImage: vi.fn(async () => ({ id: "img_1", name: "base-image-v1", status: "ready" })),
      });

      await expect(buildResources(client).deleteProviderImage(id)).rejects.toThrow(/base image/);
      expect(client.deleteImage).not.toHaveBeenCalled();
    }
  );

  // Daytona keeps an image while a sandbox created from it exists, so the
  // obligation waits for the last session that uses it.
  it("keeps the obligation for an image that a sandbox still uses", async () => {
    const client = createBuildClient({
      deleteImage: vi.fn(async () => {
        throw new DaytonaApiError("1 sandbox still references it", 409, "CONFLICT");
      }),
    });

    await expect(buildResources(client).deleteProviderImage("img_1")).rejects.toMatchObject({
      errorType: "transient",
      message: "Daytona image is still used by a sandbox",
    });
  });
});
