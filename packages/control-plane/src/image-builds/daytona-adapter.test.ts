import { describe, expect, it, vi } from "vitest";
import {
  DaytonaApiError,
  type DaytonaImageResponse,
  type DaytonaSandboxResponse,
} from "../sandbox/daytona-rest-client";
import { RequestDeadlineError } from "../sandbox/request-deadline";
import type {
  DaytonaImageBuildResources,
  DaytonaImageBuildTriggerConfig,
} from "./daytona-build-resources";
import { DaytonaImageBuildAdapter } from "./daytona-adapter";
import { ImageBuildFinalizationAttemptError } from "./finalization-error";
import type { ImageBuildPlan, FinalizeImageBuildInput } from "./types";

const BUILD_ID = "imgb-acme-web-1757000000000-ab12";
const SOURCE_ID = "sbx_abc123";
const correlation = { request_id: "request-1", trace_id: "trace-1" };

function image(status: string): DaytonaImageResponse {
  return { id: "img_1", name: "oi-image-abc", status };
}

function source(lifetimeMs: number): DaytonaSandboxResponse {
  const timeoutAt = new Date(Date.now() + lifetimeMs).toISOString();
  return { id: SOURCE_ID, status: "running", lifecycle_policy: { timeout_at: timeoutAt } };
}

function baseResources() {
  return {
    triggerImageBuild: vi.fn(async (_config: DaytonaImageBuildTriggerConfig) => undefined),
    getBuildSandbox: vi.fn(async (): Promise<DaytonaSandboxResponse | null> => source(3_600_000)),
    captureBuildImage: vi.fn(async () => undefined),
    findBuildImage: vi.fn(async (): Promise<DaytonaImageResponse | null> => image("ready")),
    getImage: vi.fn(async (): Promise<DaytonaImageResponse | null> => image("ready")),
    deleteBuildSandbox: vi.fn(async () => undefined),
    deleteProviderImage: vi.fn(async () => undefined),
    findBuildSandbox: vi.fn(async (): Promise<DaytonaSandboxResponse | null> => null),
  };
}

type ResourcesMock = ReturnType<typeof baseResources>;

function createResources(overrides: Partial<ResourcesMock> = {}): ResourcesMock {
  return { ...baseResources(), ...overrides };
}

function createAdapter(resources: ResourcesMock) {
  return new DaytonaImageBuildAdapter(resources as unknown as DaytonaImageBuildResources);
}

function plan(overrides: Partial<ImageBuildPlan> = {}): ImageBuildPlan {
  return {
    buildId: BUILD_ID,
    scope: { kind: "repo", id: "acme/web" },
    repositories: [{ repoOwner: "acme", repoName: "web", baseBranch: "main" }],
    repositoriesFingerprint: "fp-1",
    callbackUrl: "https://worker.test/image-builds/build-complete",
    failureCallbackUrl: "https://worker.test/image-builds/build-failed",
    buildTimeoutMs: 1_800_000,
    correlation,
    callbackToken: "a".repeat(64),
    cloneAuth: { type: "credential_helper", token: "clone-1" },
    resources: { cpuCores: 2, memoryMib: 4096 },
    ...overrides,
  };
}

function finalizeInput(overrides: Partial<FinalizeImageBuildInput> = {}): FinalizeImageBuildInput {
  return {
    buildId: BUILD_ID,
    providerSessionId: SOURCE_ID,
    correlation,
    operation: null,
    reserveOperation: vi.fn(async (_ref: string, _deadlineAt: number) => true),
    ...overrides,
  };
}

describe("DaytonaImageBuildAdapter start", () => {
  it("passes the resolved plan through, with the clone token only when one was brokered", async () => {
    const resources = createResources();
    const bindProviderSession = vi.fn(async () => undefined);

    await createAdapter(resources).startBuild(plan(), { bindProviderSession });

    expect(resources.triggerImageBuild).toHaveBeenCalledWith(
      expect.objectContaining({
        buildId: BUILD_ID,
        scopeKind: "repo",
        scopeId: "acme/web",
        cloneToken: "clone-1",
        buildExecutionTimeoutSeconds: 1800,
        // The provider session outlives the execution budget so finalization
        // still has a sandbox to capture.
        providerSessionTimeoutSeconds: 2400,
        resources: { cpuCores: 2, memoryMib: 4096 },
        onProviderSessionCreated: bindProviderSession,
      })
    );

    await createAdapter(resources).startBuild(plan({ cloneAuth: { type: "unavailable" } }), {
      bindProviderSession,
    });
    expect(resources.triggerImageBuild.mock.calls[1][0]).toMatchObject({ cloneToken: undefined });
  });
});

describe("DaytonaImageBuildAdapter capture", () => {
  it.each([
    ["HTTP 429", () => new DaytonaApiError("rate limited", 429)],
    ["HTTP 502", () => new DaytonaApiError("bad gateway", 502)],
    ["a request timeout", () => new RequestDeadlineError("daytona", "GET /", 15_000)],
    ["a network failure", () => new TypeError("fetch failed")],
  ])("retries when the initial source read hits %s", async (_name, failure) => {
    const resources = createResources({
      getBuildSandbox: vi.fn(async () => {
        throw failure();
      }),
    });
    const reserveOperation = vi.fn(async (_ref: string, _deadlineAt: number) => true);

    await expect(
      createAdapter(resources).finalizeSuccessfulBuild(finalizeInput({ reserveOperation }))
    ).rejects.toMatchObject({ outcome: "definitely_not_created" });

    expect(reserveOperation).not.toHaveBeenCalled();
    expect(resources.captureBuildImage).not.toHaveBeenCalled();
  });

  it("fails a permanent initial source-read error", async () => {
    const resources = createResources({
      getBuildSandbox: vi.fn(async () => {
        throw new DaytonaApiError("unauthorized", 401);
      }),
    });

    await expect(
      createAdapter(resources).finalizeSuccessfulBuild(finalizeInput())
    ).rejects.toMatchObject({ status: 401 });
    expect(resources.captureBuildImage).not.toHaveBeenCalled();
  });

  it("reserves the capture's name before submitting it", async () => {
    const resources = createResources();
    const order: string[] = [];
    resources.captureBuildImage.mockImplementation(async () => {
      order.push("capture");
    });
    const reserveOperation = vi.fn(async (_ref: string, _deadlineAt: number) => {
      order.push("reserve");
      return true;
    });

    const artifact = await createAdapter(resources).finalizeSuccessfulBuild(
      finalizeInput({ reserveOperation })
    );

    expect(order).toEqual(["reserve", "capture"]);
    expect(artifact).toEqual({ providerImageId: "img_1", providerSessionId: SOURCE_ID });
    // The reserved name is derived from the build id alone, so a later
    // delivery can reconcile it without any record of this call.
    expect(reserveOperation.mock.calls[0][0]).toMatch(/^oi-image-[0-9a-f]{24}$/);
    expect(resources.captureBuildImage).toHaveBeenCalledWith(
      SOURCE_ID,
      reserveOperation.mock.calls[0][0],
      undefined
    );
  });

  it("bounds the capture by the source's own expiry", async () => {
    const expiring = source(5 * 60_000);
    const resources = createResources({ getBuildSandbox: vi.fn(async () => expiring) });
    const reserveOperation = vi.fn(async (_ref: string, _deadlineAt: number) => true);

    await createAdapter(resources).finalizeSuccessfulBuild(finalizeInput({ reserveOperation }));

    // Headroom before the source disappears, so the operation is abandoned
    // while there is still time to clean up after it.
    const expiresAt = Date.parse(expiring.lifecycle_policy?.timeout_at ?? "");
    expect(reserveOperation.mock.calls[0][1]).toBe(expiresAt - 60_000);
  });

  it("reserves nothing for a source with no lifetime left to capture from", async () => {
    const resources = createResources({ getBuildSandbox: vi.fn(async () => source(30_000)) });
    const reserveOperation = vi.fn(async (_ref: string, _deadlineAt: number) => true);

    // The headroom already puts the deadline in the past: submitting would
    // ask for a capture and give up on it in the same pass, leaving an
    // obligation nothing can settle until the source's lifetime is up.
    await expect(
      createAdapter(resources).finalizeSuccessfulBuild(finalizeInput({ reserveOperation }))
    ).rejects.toThrow(/expires before its capture/);
    expect(reserveOperation).not.toHaveBeenCalled();
    expect(resources.captureBuildImage).not.toHaveBeenCalled();
  });

  it("submits nothing when another delivery holds the reservation", async () => {
    const resources = createResources();

    await expect(
      createAdapter(resources).finalizeSuccessfulBuild(
        finalizeInput({
          reserveOperation: vi.fn(async (_ref: string, _deadlineAt: number) => false),
        })
      )
    ).rejects.toMatchObject({ outcome: "pending" });
    expect(resources.captureBuildImage).not.toHaveBeenCalled();
  });

  it("only reconciles a recorded operation, never capturing again", async () => {
    const resources = createResources();
    const reserveOperation = vi.fn(async (_ref: string, _deadlineAt: number) => true);

    const artifact = await createAdapter(resources).finalizeSuccessfulBuild(
      finalizeInput({
        operation: { ref: "oi-image-abc", deadlineAt: Date.now() + 60_000 },
        reserveOperation,
      })
    );

    expect(artifact.providerImageId).toBe("img_1");
    expect(resources.captureBuildImage).not.toHaveBeenCalled();
    expect(reserveOperation).not.toHaveBeenCalled();
    // The source is part of the lookup: it is what proves the image is ours.
    expect(resources.findBuildImage).toHaveBeenCalledWith("oi-image-abc", SOURCE_ID, undefined);
  });

  it.each([
    ["HTTP 503", () => new DaytonaApiError("service unavailable", 503)],
    ["a request timeout", () => new RequestDeadlineError("daytona", "GET /", 15_000)],
    ["a network failure", () => new TypeError("fetch failed")],
  ])("reconciles its reserved name after capture submission hits %s", async (_name, failure) => {
    const resources = createResources({
      captureBuildImage: vi.fn(async () => {
        throw failure();
      }),
    });
    const reserveOperation = vi.fn(async (_ref: string, _deadlineAt: number) => true);

    await expect(
      createAdapter(resources).finalizeSuccessfulBuild(finalizeInput({ reserveOperation }))
    ).resolves.toEqual({ providerImageId: "img_1", providerSessionId: SOURCE_ID });

    expect(reserveOperation).toHaveBeenCalledOnce();
    expect(resources.captureBuildImage).toHaveBeenCalledOnce();
    expect(resources.findBuildImage).toHaveBeenCalledWith(
      reserveOperation.mock.calls[0][0],
      SOURCE_ID,
      undefined
    );
  });

  it.each([400, 429])(
    "fails a provider-confirmed capture-submission rejection (%s) without adopting an artifact",
    async (status) => {
      const resources = createResources({
        captureBuildImage: vi.fn(async () => {
          throw new DaytonaApiError("capture request rejected", status);
        }),
      });

      await expect(
        createAdapter(resources).finalizeSuccessfulBuild(finalizeInput())
      ).rejects.toMatchObject({ status });
      expect(resources.findBuildImage).not.toHaveBeenCalled();
    }
  );

  it("keeps polling an image that is not there or not complete yet", async () => {
    vi.useFakeTimers();
    try {
      const resources = createResources();
      resources.findBuildImage
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(image("building"))
        .mockResolvedValueOnce(image("a-status-from-the-future"));

      const finalizing = createAdapter(resources).finalizeSuccessfulBuild(
        finalizeInput({ operation: { ref: "oi-image-abc", deadlineAt: Date.now() + 600_000 } })
      );
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(finalizing).resolves.toMatchObject({ providerImageId: "img_1" });
      expect(resources.findBuildImage).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["HTTP 429", () => new DaytonaApiError("rate limited", 429)],
    ["HTTP 503", () => new DaytonaApiError("service unavailable", 503)],
    ["a request timeout", () => new RequestDeadlineError("daytona", "GET /", 15_000)],
    ["a network failure", () => new TypeError("fetch failed")],
  ])("keeps reconciling after an image read hits %s", async (_name, failure) => {
    vi.useFakeTimers();
    try {
      const resources = createResources();
      resources.findBuildImage.mockRejectedValueOnce(failure());

      const finalizing = createAdapter(resources).finalizeSuccessfulBuild(
        finalizeInput({ operation: { ref: "oi-image-abc", deadlineAt: Date.now() + 600_000 } })
      );
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(finalizing).resolves.toEqual({
        providerImageId: "img_1",
        providerSessionId: SOURCE_ID,
      });
      expect(resources.findBuildImage).toHaveBeenCalledTimes(2);
      expect(resources.captureBuildImage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the fixed operation deadline across repeated transient read failures", async () => {
    vi.useFakeTimers();
    try {
      const resources = createResources({
        findBuildImage: vi.fn(async () => {
          throw new DaytonaApiError("service unavailable", 503);
        }),
      });
      const deadlineAt = Date.now() + 6_000;

      const outcome = createAdapter(resources)
        .finalizeSuccessfulBuild(finalizeInput({ operation: { ref: "oi-image-abc", deadlineAt } }))
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(await outcome).toMatchObject({
        name: "ImageBuildFinalizationAttemptError",
        outcome: "ambiguous",
      });
      expect(Date.now()).toBeGreaterThanOrEqual(deadlineAt);
      expect(resources.captureBuildImage).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a permanent image-read error instead of waiting it out", async () => {
    const resources = createResources({
      findBuildImage: vi.fn(async () => {
        throw new DaytonaApiError("unauthorized", 401);
      }),
    });

    await expect(
      createAdapter(resources).finalizeSuccessfulBuild(
        finalizeInput({ operation: { ref: "oi-image-abc", deadlineAt: Date.now() + 600_000 } })
      )
    ).rejects.toMatchObject({ status: 401 });
    expect(resources.findBuildImage).toHaveBeenCalledOnce();
  });

  it("reports a still-unpublished capture as pending when the attempt runs out", async () => {
    vi.useFakeTimers();
    try {
      const resources = createResources({ findBuildImage: vi.fn(async () => null) });

      const finalizing = createAdapter(resources).finalizeSuccessfulBuild(
        finalizeInput({ operation: { ref: "oi-image-abc", deadlineAt: Date.now() + 600_000 } })
      );
      const outcome = finalizing.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(120_000);

      expect(await outcome).toMatchObject({
        name: "ImageBuildFinalizationAttemptError",
        outcome: "pending",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up once the operation's own deadline has passed", async () => {
    const resources = createResources({ findBuildImage: vi.fn(async () => null) });

    await expect(
      createAdapter(resources).finalizeSuccessfulBuild(
        finalizeInput({ operation: { ref: "oi-image-abc", deadlineAt: Date.now() - 1 } })
      )
    ).rejects.toMatchObject({
      name: "ImageBuildFinalizationAttemptError",
      outcome: "ambiguous",
    });
  });

  it("fails a capture that ended as failed rather than waiting it out", async () => {
    const resources = createResources({
      findBuildImage: vi.fn(async () => ({ ...image("failed"), error: "disk is gone" })),
    });

    const error = await createAdapter(resources)
      .finalizeSuccessfulBuild(
        finalizeInput({ operation: { ref: "oi-image-abc", deadlineAt: Date.now() + 600_000 } })
      )
      .catch((thrown: unknown) => thrown);

    expect(error).toMatchObject({ message: "Daytona image capture failed: disk is gone" });
    expect(error).not.toBeInstanceOf(ImageBuildFinalizationAttemptError);
  });

  it("fails a build whose source is already gone", async () => {
    const resources = createResources({ getBuildSandbox: vi.fn(async () => null) });

    await expect(createAdapter(resources).finalizeSuccessfulBuild(finalizeInput())).rejects.toThrow(
      /no longer exists/
    );
    expect(resources.captureBuildImage).not.toHaveBeenCalled();
  });
});

describe("DaytonaImageBuildAdapter cleanup", () => {
  it("deletes the exact source of the build it is tearing down", async () => {
    const resources = createResources();
    const adapter = createAdapter(resources);
    const signal = new AbortController().signal;

    await adapter.cleanupCompletedBuild({
      buildId: BUILD_ID,
      providerSessionId: SOURCE_ID,
      correlation,
      signal,
    });
    await adapter.cleanupFailedBuild({
      buildId: BUILD_ID,
      providerSessionId: SOURCE_ID,
      errorMessage: "setup failed",
      correlation,
      signal,
    });

    expect(resources.deleteBuildSandbox).toHaveBeenNthCalledWith(1, SOURCE_ID, BUILD_ID, signal);
    expect(resources.deleteBuildSandbox).toHaveBeenNthCalledWith(2, SOURCE_ID, BUILD_ID, signal);
  });

  it("deletes a captured image by its artifact id", async () => {
    const resources = createResources();

    await createAdapter(resources).deleteImage({
      image: { providerImageId: "img_1", providerSessionId: SOURCE_ID },
      correlation,
    });

    expect(resources.deleteProviderImage).toHaveBeenCalledWith("img_1", undefined);
  });

  it("recovers a source whose create response was lost", async () => {
    const resources = createResources({ findBuildSandbox: vi.fn(async () => source(60_000)) });

    await expect(
      createAdapter(resources).recoverUnboundSource({ buildId: BUILD_ID, correlation })
    ).resolves.toEqual({ providerSessionId: SOURCE_ID });

    const missing = createResources();
    await expect(
      createAdapter(missing).recoverUnboundSource({ buildId: BUILD_ID, correlation })
    ).resolves.toBeNull();
  });
});

describe("DaytonaImageBuildAdapter orphan operations", () => {
  const orphan = {
    buildId: BUILD_ID,
    operationRef: "oi-image-abc",
    providerSessionId: SOURCE_ID,
    correlation,
  };

  it("settles an operation that produced nothing", async () => {
    const resources = createResources({ findBuildImage: vi.fn(async () => null) });

    await expect(createAdapter(resources).reconcileOrphanOperation(orphan)).resolves.toEqual({
      type: "absent",
    });
    expect(resources.deleteProviderImage).not.toHaveBeenCalled();
  });

  // Settling on an ownership question nobody answered would clear the row's
  // only record of an image that may be this build's, and the artifact would
  // outlive everything that knows about it.
  it("keeps an obligation whose row no longer names a source sandbox", async () => {
    const resources = createResources();

    await expect(
      createAdapter(resources).reconcileOrphanOperation({ ...orphan, providerSessionId: null })
    ).resolves.toEqual({ type: "pending" });
    expect(resources.deleteProviderImage).not.toHaveBeenCalled();

    resources.getImage.mockResolvedValue(null);
    await expect(
      createAdapter(resources).reconcileOrphanOperation({ ...orphan, providerSessionId: null })
    ).resolves.toEqual({ type: "absent" });
  });

  it.each(["ready", "failed"])(
    "reclaims a %s artifact the build no longer has a use for",
    async (status) => {
      const resources = createResources({ findBuildImage: vi.fn(async () => image(status)) });

      await expect(createAdapter(resources).reconcileOrphanOperation(orphan)).resolves.toEqual({
        type: "deleted",
      });
      expect(resources.deleteProviderImage).toHaveBeenCalledWith("img_1", undefined);
    }
  );

  it.each(["queued", "pending", "building"])(
    "keeps an obligation whose artifact is still %s",
    async (status) => {
      const resources = createResources({ findBuildImage: vi.fn(async () => image(status)) });

      await expect(createAdapter(resources).reconcileOrphanOperation(orphan)).resolves.toEqual({
        type: "pending",
      });
      expect(resources.deleteProviderImage).not.toHaveBeenCalled();
    }
  );
});
