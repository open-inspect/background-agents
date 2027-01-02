/**
 * Unit tests for DaytonaSandboxProvider.
 *
 * Tests env-var assembly, label construction, code-server password derivation,
 * tunnel URL generation, and error handling for create/resume/stop flows.
 */

import { TEST_MODELS } from "@open-inspect/shared/models";
import { describe, it, expect, vi, afterEach } from "vitest";
import { computeHmacHex } from "@open-inspect/shared/auth";
import { DEFAULT_TERMINAL_PORT } from "@open-inspect/shared/types/integrations";
import { deriveVncPassword } from "../sandbox-env";
import { DaytonaSandboxProvider, type DaytonaProviderConfig } from "./daytona-provider";
import { PrebuiltImageUnavailableError, SandboxProviderError } from "../provider";
import type {
  CreateSandboxConfig,
  CreateSandboxResult,
  ResumeConfig,
  StopConfig,
} from "../provider";
import {
  DaytonaNotFoundError,
  DaytonaApiError,
  type DaytonaRestClient,
  type DaytonaSandboxResponse,
  type DaytonaSignedPreviewUrlResponse,
  type DaytonaCreateSandboxParams,
  type DaytonaRestConfig,
  type DaytonaStartResponse,
} from "../daytona-rest-client";

// ==================== Mock Factories ====================

const defaultRestConfig: DaytonaRestConfig = {
  apiUrl: "https://daytona.test",
  apiKey: "test-api-key",
  baseSnapshot: "base-image-v1",
};

function createMockClient(
  overrides: Partial<{
    createSandbox: (params: DaytonaCreateSandboxParams) => Promise<DaytonaSandboxResponse>;
    getSandbox: (id: string) => Promise<DaytonaSandboxResponse>;
    getSandboxWhenStopped: (id: string) => Promise<DaytonaSandboxResponse>;
    startSandbox: (id: string) => Promise<DaytonaStartResponse>;
    stopSandbox: (id: string) => Promise<void>;
    deleteSandbox: (id: string) => Promise<void>;
    createSignedPreviewUrl: (
      id: string,
      port: number,
      expiry: number
    ) => Promise<DaytonaSignedPreviewUrlResponse>;
  }> = {},
  configOverrides: Partial<DaytonaRestConfig> = {}
): DaytonaRestClient {
  const config = { ...defaultRestConfig, ...configOverrides };
  return {
    config,
    requireBaseSnapshot: vi.fn(() => {
      if (!config.baseSnapshot) throw new Error("DAYTONA_BASE_SNAPSHOT is required");
      return config.baseSnapshot;
    }),
    createSandbox: vi.fn(async (): Promise<DaytonaSandboxResponse> => ({
      id: "daytona-sandbox-id",
      status: "running",
    })),
    getSandbox: vi.fn(async (): Promise<DaytonaSandboxResponse> => ({
      id: "daytona-sandbox-id",
      status: "running",
      version: 9,
    })),
    getSandboxWhenStopped: vi.fn(async (): Promise<DaytonaSandboxResponse> => ({
      id: "daytona-sandbox-id",
      status: "stopped",
    })),
    startSandbox: vi.fn(async (): Promise<DaytonaStartResponse> => ({ version: 8 })),
    stopSandbox: vi.fn(async () => {}),
    deleteSandbox: vi.fn(async () => {}),
    createSignedPreviewUrl: vi.fn(async (): Promise<DaytonaSignedPreviewUrlResponse> => ({
      url: "https://preview.test/signed",
    })),
    ...overrides,
  } as unknown as DaytonaRestClient;
}

const defaultProviderConfig: DaytonaProviderConfig = {
  scmProvider: "github",
  sandboxAccessPasswordSecret: "test-secret-key",
  autoStopIntervalMinutes: 120,
};

const baseCreateConfig: CreateSandboxConfig = {
  sessionId: "session-123",
  sandboxId: "sandbox-456",
  repoOwner: "testowner",
  repoName: "testrepo",
  controlPlaneUrl: "https://control-plane.test",
  sandboxAuthToken: "auth-token-abc",
  harness: "opencode" as const,
  provider: "anthropic",
  model: TEST_MODELS.default,
};

const baseResumeConfig: ResumeConfig = {
  providerObjectId: "daytona-sandbox-id",
  sessionId: "session-123",
  sandboxId: "sandbox-456",
};

const baseStopConfig: StopConfig = {
  providerObjectId: "daytona-sandbox-id",
  sessionId: "session-123",
  reason: "inactivity_timeout",
  intent: "preserve",
};

/**
 * Settle a create on the fake clock. Its key is derived before the first
 * request, by real asynchronous work the clock does not drive.
 */
async function settleCreate(
  client: DaytonaRestClient,
  creating: Promise<CreateSandboxResult>
): Promise<CreateSandboxResult | SandboxProviderError> {
  const outcome = creating.catch((error: SandboxProviderError) => error);
  await vi.waitFor(() => expect(client.createSandbox).toHaveBeenCalled());
  await vi.runAllTimersAsync();
  return await outcome;
}

// ==================== Tests ====================

describe("DaytonaSandboxProvider", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe("capabilities", () => {
    it("reports correct capabilities", () => {
      const provider = new DaytonaSandboxProvider(createMockClient(), defaultProviderConfig);
      expect(provider.name).toBe("daytona");
      expect(provider.capabilities).toEqual({
        supportsSandboxTimeout: false,
        supportsSnapshots: false,
        supportsRestore: false,
        supportsPersistentResume: true,
        supportsExplicitStop: true,
      });
    });
  });

  describe("createSandbox", () => {
    it("happy path: creates sandbox with env vars, labels, and tunnel URLs", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      const requestedAtMs = Date.now();
      const result = await provider.createSandbox(baseCreateConfig);

      expect(result.sandboxId).toBe("sandbox-456");
      expect(result.providerObjectId).toBe("daytona-sandbox-id");
      expect(result.createdAt).toBeGreaterThan(0);

      // Verify create was called with correct params
      const createCall = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(createCall).toMatchObject({
        name: "sandbox-456",
        image: "base-image-v1",
        memory_mib: 2048,
        persistent: true,
        create_timeout_seconds: 180,
        lifecycle_policy: {
          timeout_seconds: 86_400,
          on_timeout: "stop",
          idle_expiry_seconds: 7200,
          on_idle_timeout: "stop",
          wake_on_request: false,
        },
      });
      expect(createCall.cpu).toBeUndefined();

      // The control plane has to save the session before Daytona ends the run.
      expect(result.lifetime).toMatchObject({
        kind: "finite",
        source: "conservative_start_bound",
      });
      const expiresAtMs = result.lifetime.kind === "finite" ? result.lifetime.expiresAtMs : 0;
      expect(expiresAtMs - requestedAtMs).toBeGreaterThanOrEqual(86_400_000);
      expect(expiresAtMs - requestedAtMs).toBeLessThan(86_400_000 + 5_000);
    });

    it("waits for a queued sandbox to run before it reports one", async () => {
      vi.useFakeTimers();
      const getSandbox = vi
        .fn()
        .mockResolvedValueOnce({ id: "daytona-sandbox-id", status: "queued" })
        .mockResolvedValue({ id: "daytona-sandbox-id", status: "running" });
      const client = createMockClient({
        createSandbox: vi.fn(async () => ({ id: "daytona-sandbox-id", status: "queued" })),
        getSandbox,
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      const result = await settleCreate(client, provider.createSandbox(baseCreateConfig));

      expect(result).toMatchObject({ providerObjectId: "daytona-sandbox-id" });
      expect(getSandbox).toHaveBeenCalledTimes(2);
      expect(client.deleteSandbox).not.toHaveBeenCalled();
    });

    it("deletes a sandbox that found no capacity, and says so", async () => {
      const client = createMockClient({
        createSandbox: vi.fn(async () => ({ id: "daytona-sandbox-id", status: "queued" })),
        getSandbox: async () => ({
          id: "daytona-sandbox-id",
          status: "failed",
          error: "queue_timed_out",
        }),
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await expect(provider.createSandbox(baseCreateConfig)).rejects.toMatchObject({
        errorType: "transient",
        message: expect.stringContaining("Daytona had no free capacity"),
      });
      expect(client.createSandbox).toHaveBeenCalledTimes(1);
      expect(client.deleteSandbox).toHaveBeenCalledExactlyOnceWith("daytona-sandbox-id");
    });

    it("deletes a sandbox that is still queued when it gives up", async () => {
      vi.useFakeTimers();
      const client = createMockClient({
        createSandbox: vi.fn(async () => ({ id: "daytona-sandbox-id", status: "queued" })),
        getSandbox: async () => ({ id: "daytona-sandbox-id", status: "queued" }),
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      const result = await settleCreate(client, provider.createSandbox(baseCreateConfig));

      expect(result).toMatchObject({ errorType: "transient" });
      expect(client.deleteSandbox).toHaveBeenCalledExactlyOnceWith("daytona-sandbox-id");
    });

    it("gives every spawn attempt its own idempotency key", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox(baseCreateConfig);
      await provider.createSandbox(baseCreateConfig);
      await provider.createSandbox({ ...baseCreateConfig, sandboxId: "sandbox-457" });
      await provider.createSandbox({ ...baseCreateConfig, sessionId: "session-124" });

      const keys = vi.mocked(client.createSandbox).mock.calls.map(([p]) => p.idempotency_key);
      expect(keys[0]).toMatch(/^openinspect-[0-9a-f]{64}$/);
      expect(keys[1]).toBe(keys[0]);
      expect(new Set(keys).size).toBe(3);
    });

    it("keeps the sandbox name inside Daytona's limits", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox({
        ...baseCreateConfig,
        sandboxId: "sandbox-group/sub group-repo-1757000000000",
      });
      await provider.createSandbox({
        ...baseCreateConfig,
        sandboxId: `sandbox-owner-${"r".repeat(200)}-1757000000001`,
      });

      const names = vi.mocked(client.createSandbox).mock.calls.map(([p]) => p.name);
      expect(names[0]).toBe("sandbox-group-sub-group-repo-1757000000000");
      expect(names[1]).toMatch(/^sandbox-owner-r+-1757000000001$/);
      expect(names[1]).toHaveLength(128);
    });

    it("reserves the resources the session asks for", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox({
        ...baseCreateConfig,
        sandboxSettings: { cpuCores: 2, memoryMib: 8192 },
      });

      expect(vi.mocked(client.createSandbox).mock.calls[0][0]).toMatchObject({
        cpu: 2,
        memory_mib: 8192,
      });
    });

    it("never stops an idle sandbox when the interval is 0", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, {
        ...defaultProviderConfig,
        autoStopIntervalMinutes: 0,
      });

      await provider.createSandbox(baseCreateConfig);

      // Daytona refuses an idle action without an idle expiry.
      expect(vi.mocked(client.createSandbox).mock.calls[0][0].lifecycle_policy).toEqual({
        timeout_seconds: 86_400,
        on_timeout: "stop",
        idle_expiry_seconds: -1,
        wake_on_request: false,
      });
    });

    // Daytona refuses the whole create over one of its own names.
    it("drops user env vars under names Daytona reserves", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox({
        ...baseCreateConfig,
        userEnvVars: {
          DAYTONA_API_KEY: "user-daytona-key",
          DAYTONA_API_URL: "https://api.daytona.com",
          DAYTONA_API_URL_OLD: "x",
          RLP_TOKEN: "x",
          MY_DAYTONA_KEY: "kept",
        },
      });

      const { env } = vi.mocked(client.createSandbox).mock.calls[0][0];
      expect(env).toMatchObject({
        DAYTONA_API_URL: "https://api.daytona.com",
        MY_DAYTONA_KEY: "kept",
      });
      expect(Object.keys(env)).not.toContain("DAYTONA_API_KEY");
      expect(Object.keys(env)).not.toContain("DAYTONA_API_URL_OLD");
      expect(Object.keys(env)).not.toContain("RLP_TOKEN");
      const logged = warn.mock.calls.flat().join();
      expect(logged).toContain("DAYTONA_API_KEY");
      expect(logged).not.toContain("user-daytona-key");
    });

    it("assembles env vars correctly for GitHub, without embedding any token", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox(baseCreateConfig);

      const createCall = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0];
      const envVars = createCall.env;

      expect(envVars.PYTHONUNBUFFERED).toBe("1");
      expect(envVars.SANDBOX_ID).toBe("sandbox-456");
      expect(envVars.CONTROL_PLANE_URL).toBe("https://control-plane.test");
      expect(envVars.SANDBOX_AUTH_TOKEN).toBe("auth-token-abc");
      expect(envVars.REPO_OWNER).toBe("testowner");
      expect(envVars.REPO_NAME).toBe("testrepo");
      expect(envVars.VCS_HOST).toBe("github.com");
      expect(envVars.VCS_CLONE_USERNAME).toBe("x-access-token");
      // Git authenticates via the sandbox credential helper, not env vars.
      expect(envVars.VCS_CLONE_TOKEN).toBeUndefined();
      expect(envVars.GITHUB_APP_TOKEN).toBeUndefined();
      expect(envVars.GITHUB_TOKEN).toBeUndefined();

      const sessionConfig = JSON.parse(envVars.SESSION_CONFIG);
      expect(sessionConfig).toEqual({
        session_id: "session-123",
        harness: "opencode",
        repo_owner: "testowner",
        repo_name: "testrepo",
        provider: "anthropic",
        model: TEST_MODELS.default,
        bridge_early_connect: true,
      });
    });

    it("assembles env vars correctly for GitLab", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, {
        ...defaultProviderConfig,
        scmProvider: "gitlab",
        gitlabAccessToken: "glpat-test-token",
        sandboxAccessPasswordSecret: "secret",
      });

      await provider.createSandbox(baseCreateConfig);

      const envVars = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0].env;
      expect(envVars.VCS_HOST).toBe("gitlab.com");
      expect(envVars.VCS_CLONE_USERNAME).toBe("oauth2");
      expect(envVars.VCS_CLONE_TOKEN).toBeUndefined();
    });

    it("maps bitbucket to the Bitbucket clone identity", async () => {
      // Daytona historically collapsed bitbucket to the GitHub identity (a
      // pre-Bitbucket-support drift that made bitbucket clones impossible);
      // it now resolves the real Bitbucket identity like every provider.
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, {
        ...defaultProviderConfig,
        scmProvider: "bitbucket",
        sandboxAccessPasswordSecret: "secret",
      });

      await provider.createSandbox(baseCreateConfig);

      const envVars = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0].env;
      expect(envVars.VCS_HOST).toBe("bitbucket.org");
      expect(envVars.VCS_CLONE_USERNAME).toBe("x-token-auth");
    });

    it("includes branch in SESSION_CONFIG when provided", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox({ ...baseCreateConfig, branch: "feature/test" });

      const envVars = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0].env;
      const sessionConfig = JSON.parse(envVars.SESSION_CONFIG);
      expect(sessionConfig.branch).toBe("feature/test");
    });

    it("includes mcp_servers in SESSION_CONFIG when provided", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox({
        ...baseCreateConfig,
        mcpServers: [{ id: "mcp-1", name: "Tool", type: "local", enabled: true }],
      });

      const envVars = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0].env;
      const sessionConfig = JSON.parse(envVars.SESSION_CONFIG);
      expect(sessionConfig.mcp_servers).toEqual([
        { id: "mcp-1", name: "Tool", type: "local", enabled: true },
      ]);
    });

    it("includes user env vars (repo secrets) with system vars taking precedence", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox({
        ...baseCreateConfig,
        userEnvVars: { MY_SECRET: "value123", SANDBOX_ID: "should-be-overridden" },
      });

      const envVars = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0].env;
      expect(envVars.MY_SECRET).toBe("value123");
      // System var overrides user-provided duplicate
      expect(envVars.SANDBOX_ID).toBe("sandbox-456");
    });

    it("builds labels correctly", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox(baseCreateConfig);

      const createCall = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0];
      const labels = createCall.labels;
      expect(labels).toEqual({
        openinspect_framework: "open-inspect",
        openinspect_session_id: "session-123",
        openinspect_repo: "testowner/testrepo",
        openinspect_expected_sandbox_id: "sandbox-456",
      });
    });

    it("omits repo label for no-repository sandboxes", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox({
        ...baseCreateConfig,
        repoOwner: null,
        repoName: null,
      });

      const createCall = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(createCall.env).toMatchObject({
        REPO_OWNER: "",
        REPO_NAME: "",
      });
      const labels = createCall.labels;
      expect(labels).toEqual({
        openinspect_framework: "open-inspect",
        openinspect_session_id: "session-123",
        openinspect_expected_sandbox_id: "sandbox-456",
      });
    });

    it("passes the target as the region when set", async () => {
      const client = createMockClient({}, { target: "eu" });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox(baseCreateConfig);

      const createCall = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(createCall.region_id).toBe("eu");
    });

    it("leaves the region to Daytona when no target is set", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox(baseCreateConfig);

      const createCall = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0];
      expect(createCall).not.toHaveProperty("region_id");
    });

    it("never embeds a token in the sandbox environment", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox(baseCreateConfig);

      const envVars = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0].env;
      expect(envVars.VCS_CLONE_TOKEN).toBeUndefined();
      expect(envVars.GITHUB_APP_TOKEN).toBeUndefined();
      expect(envVars.GITHUB_TOKEN).toBeUndefined();
    });

    it("sets AGENT_SLACK_NOTIFY_ENABLED=true when agentSlackNotifyEnabled is on", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox({ ...baseCreateConfig, agentSlackNotifyEnabled: true });

      const envVars = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0].env;
      expect(envVars.AGENT_SLACK_NOTIFY_ENABLED).toBe("true");
    });

    it("omits AGENT_SLACK_NOTIFY_ENABLED when disabled (absent key, not 'false')", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox(baseCreateConfig);

      const envVars = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0].env;
      expect(envVars.AGENT_SLACK_NOTIFY_ENABLED).toBeUndefined();
    });

    it("omits AGENT_SLACK_NOTIFY_ENABLED when explicitly false", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox({ ...baseCreateConfig, agentSlackNotifyEnabled: false });

      const envVars = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0].env;
      expect(envVars.AGENT_SLACK_NOTIFY_ENABLED).toBeUndefined();
    });

    it("classifies DaytonaApiError as SandboxProviderError", async () => {
      const client = createMockClient({
        createSandbox: async () => {
          throw new DaytonaApiError("sandbox limit reached", 429, "LIMIT_EXCEEDED");
        },
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      try {
        await provider.createSandbox(baseCreateConfig);
        expect.unreachable("should have thrown");
      } catch (e) {
        expect(e).toBeInstanceOf(SandboxProviderError);
        expect((e as SandboxProviderError).errorType).toBe("permanent");
        expect((e as SandboxProviderError).message).toBe(
          "Failed to create Daytona sandbox: sandbox limit reached"
        );
      }
      expect(client.deleteSandbox).not.toHaveBeenCalled();
    });

    it("classifies 502 as transient error", async () => {
      vi.useFakeTimers();
      const client = createMockClient({
        createSandbox: vi.fn(async () => {
          throw new DaytonaApiError("bad gateway", 502);
        }),
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      const error = await settleCreate(client, provider.createSandbox(baseCreateConfig));

      expect(error).toBeInstanceOf(SandboxProviderError);
      expect((error as SandboxProviderError).errorType).toBe("transient");
    });
  });

  describe("code-server password derivation", () => {
    it("derives deterministic password via HMAC", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox({
        ...baseCreateConfig,
        codeServerEnabled: true,
      });

      const envVars = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0].env;
      const expectedDigest = await computeHmacHex("code-server:sandbox-456", "test-secret-key");
      expect(envVars.CODE_SERVER_PASSWORD).toBe(expectedDigest.slice(0, 32));
      expect(envVars.CODE_SERVER_PASSWORD).toHaveLength(32);
    });

    it("does not set CODE_SERVER_PASSWORD when disabled", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await provider.createSandbox(baseCreateConfig);

      const envVars = (client.createSandbox as ReturnType<typeof vi.fn>).mock.calls[0][0].env;
      expect(envVars.CODE_SERVER_PASSWORD).toBeUndefined();
    });

    it("injects and returns VNC access without including its port in generic tunnels", async () => {
      const client = createMockClient({
        createSignedPreviewUrl: async (_id, port) => ({ url: `https://preview.test/${port}` }),
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      const result = await provider.createSandbox({
        ...baseCreateConfig,
        vncEnabled: true,
        sandboxSettings: { vncPort: 6099, tunnelPorts: [6099, 3000] },
      });
      const envVars = vi.mocked(client.createSandbox).mock.calls[0][0].env;
      const expected = await deriveVncPassword("sandbox-456", "test-secret-key");

      expect(envVars).toMatchObject({ VNC_PASSWORD: expected, NOVNC_PORT: "6099" });
      expect(result).toMatchObject({
        vncAccess: { url: "https://preview.test/6099", password: expected },
        tunnelUrls: { "3000": "https://preview.test/3000" },
      });
    });
  });

  describe("resumeSandbox", () => {
    it("happy path: resumes a stopped sandbox", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      const requestedAtMs = Date.now();
      const result = await provider.resumeSandbox(baseResumeConfig);

      expect(result.success).toBe(true);
      expect(result.providerObjectId).toBe("daytona-sandbox-id");
      expect(client.startSandbox).toHaveBeenCalledWith("daytona-sandbox-id", 180);
      expect(client.createSignedPreviewUrl).not.toHaveBeenCalled();
      // A start begins a new run with a full lifetime.
      const expiresAtMs = result.lifetime?.kind === "finite" ? result.lifetime.expiresAtMs : 0;
      expect(expiresAtMs - requestedAtMs).toBeGreaterThanOrEqual(86_400_000);
    });

    it("takes the lifetime of a sandbox that ran already from Daytona", async () => {
      const timeoutAt = "2027-01-02T03:04:05.000Z";
      const client = createMockClient({
        startSandbox: async () => {
          throw new DaytonaApiError("sandbox is running", 409, "CONFLICT");
        },
        getSandbox: async () => ({
          id: "daytona-sandbox-id",
          status: "running",
          lifecycle_policy: { timeout_at: timeoutAt },
        }),
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await expect(provider.resumeSandbox(baseResumeConfig)).resolves.toMatchObject({
        success: true,
        lifetime: { kind: "finite", source: "provider", expiresAtMs: Date.parse(timeoutAt) },
      });
    });

    it.each([
      [
        "is not found",
        "sbx_4kQ9vXn2LmRt7bYc8HsWdE-us-east-ash-1",
        /^Sandbox no longer exists in Daytona/,
      ],
      [
        "was created on Daytona v0",
        "b47eac87-8ed2-43d0-bda9-6ce10bbf6e20",
        /created on Daytona v0 and cannot be resumed on v2. Its files are still on Daytona v0$/,
      ],
    ])("returns shouldSpawnFresh when the sandbox %s", async (_case, providerObjectId, error) => {
      const client = createMockClient({
        startSandbox: async () => {
          throw new DaytonaNotFoundError("not found", "NOT_FOUND");
        },
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      const result = await provider.resumeSandbox({ ...baseResumeConfig, providerObjectId });

      expect(result).toEqual({
        success: false,
        shouldSpawnFresh: true,
        error: expect.stringMatching(error),
      });
    });

    it("returns shouldSpawnFresh when the sandbox has failed", async () => {
      const client = createMockClient({
        startSandbox: async () => {
          throw new DaytonaApiError("sandbox is failed, not startable", 409, "CONFLICT");
        },
        getSandbox: async () => ({ id: "daytona-sandbox-id", status: "failed" }),
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await expect(provider.resumeSandbox(baseResumeConfig)).resolves.toMatchObject({
        success: false,
        shouldSpawnFresh: true,
      });
    });

    // The session keeps its sandbox: the files are still there, and a later
    // prompt can start it.
    it("does not replace a sandbox that only found no capacity", async () => {
      const client = createMockClient({
        getSandbox: async () => ({
          id: "daytona-sandbox-id",
          status: "stopped",
          last_error: "QUEUE_TIMEOUT",
          version: 9,
        }),
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      await expect(provider.resumeSandbox(baseResumeConfig)).rejects.toMatchObject({
        errorType: "transient",
        message: expect.stringContaining("Daytona had no free capacity to start the sandbox"),
      });
      expect(client.startSandbox).toHaveBeenCalledTimes(1);
      expect(client.deleteSandbox).not.toHaveBeenCalled();
    });

    it("returns VNC access after resume", async () => {
      const client = createMockClient({
        createSignedPreviewUrl: async (_id, port) => ({ url: `https://preview.test/${port}` }),
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      const result = await provider.resumeSandbox({ ...baseResumeConfig, vncEnabled: true });

      expect(result.vncAccess?.url).toBe("https://preview.test/6080");
      expect(result.vncAccess?.password).toMatch(/^[A-Za-z0-9]{8}$/);
    });

    it("tunnel URL failure does not fail the resume", async () => {
      const client = createMockClient({
        createSignedPreviewUrl: async () => {
          throw new Error("tunnel service down");
        },
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      const result = await provider.resumeSandbox({
        ...baseResumeConfig,
        codeServerEnabled: true,
      });

      expect(result.success).toBe(true);
      expect(result.codeServerUrl).toBeUndefined();
    });
  });

  describe("stopSandbox", () => {
    it("happy path: stops sandbox", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      const result = await provider.stopSandbox(baseStopConfig);

      expect(result.success).toBe(true);
      expect(client.stopSandbox).toHaveBeenCalledWith(
        "daytona-sandbox-id",
        expect.any(AbortSignal)
      );
      expect(client.deleteSandbox).not.toHaveBeenCalled();
    });

    it("deletes sandbox on replacement", async () => {
      const client = createMockClient();
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);
      const signal = AbortSignal.timeout(1_000);

      const result = await provider.stopSandbox({
        ...baseStopConfig,
        reason: "respawn",
        intent: "destroy",
        signal,
      });

      expect(result.success).toBe(true);
      expect(client.deleteSandbox).toHaveBeenCalledWith(
        "daytona-sandbox-id",
        expect.any(AbortSignal)
      );
      expect(client.stopSandbox).not.toHaveBeenCalled();
    });

    it("returns success when sandbox not found (already gone)", async () => {
      const client = createMockClient({
        deleteSandbox: async () => {
          throw new DaytonaNotFoundError("not found");
        },
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      const result = await provider.stopSandbox({ ...baseStopConfig, intent: "destroy" });

      expect(result.success).toBe(true);
    });

    it("classifies non-404 errors as SandboxProviderError", async () => {
      const client = createMockClient({
        stopSandbox: async () => {
          throw new DaytonaApiError("service unavailable", 503);
        },
      });
      const provider = new DaytonaSandboxProvider(client, defaultProviderConfig);

      try {
        await provider.stopSandbox(baseStopConfig);
        expect.unreachable("should have thrown");
      } catch (e) {
        expect(e).toBeInstanceOf(SandboxProviderError);
        expect((e as SandboxProviderError).errorType).toBe("transient");
      }
    });
  });
});

// ==================== Prebuilt images ====================

describe("DaytonaSandboxProvider prebuilt images", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const prebuiltConfig = {
    ...baseCreateConfig,
    prebuiltImageId: "img_1",
    prebuiltImageSha: "abc123",
  };

  it("spawns from the selected image and marks the boot as prebuilt", async () => {
    const client = createMockClient();

    const result = await new DaytonaSandboxProvider(client, defaultProviderConfig).createSandbox({
      ...prebuiltConfig,
      sandboxSettings: { terminalEnabled: true },
    });

    const params = vi.mocked(client.createSandbox).mock.calls[0][0];
    expect(params.image).toBe("img_1");
    expect(params.env).toMatchObject({
      FROM_REPO_IMAGE: "true",
      REPO_IMAGE_SHA: "abc123",
      IMAGE_BUILD_MODE: "false",
      RESTORED_FROM_SNAPSHOT: "false",
      OI_DEFERRED_START: "false",
      TERMINAL_ENABLED: "true",
      TTYD_PROXY_PORT: String(DEFAULT_TERMINAL_PORT),
    });
    expect(result.ttydUrl).toBe("https://preview.test/signed");
    // Presence of any callback key is what the runtime reads as a build
    // context, so a session create must set none of them.
    for (const key of Object.keys(params.env)) {
      expect(key.startsWith("OI_REPO_IMAGE_")).toBe(false);
    }
  });

  it("states every boot marker on a base-image spawn too", async () => {
    const client = createMockClient();

    await new DaytonaSandboxProvider(client, defaultProviderConfig).createSandbox(baseCreateConfig);

    const params = vi.mocked(client.createSandbox).mock.calls[0][0];
    expect(params.image).toBe("base-image-v1");
    expect(params.env).toMatchObject({
      FROM_REPO_IMAGE: "false",
      IMAGE_BUILD_MODE: "false",
      RESTORED_FROM_SNAPSHOT: "false",
      OI_DEFERRED_START: "false",
    });
    expect(params.env.REPO_IMAGE_SHA).toBeUndefined();
  });

  it.each([
    new DaytonaNotFoundError("image not found", "IMAGE_NOT_FOUND"),
    new DaytonaApiError("image is not ready", 409, "IMAGE_NOT_READY"),
    new DaytonaApiError("no region can start the image", 409, "REGION_UNAVAILABLE"),
  ])("refuses an image Daytona cannot start from as unusable ($code)", async (refusal) => {
    const client = createMockClient({
      createSandbox: async () => {
        throw refusal;
      },
    });

    const error = await new DaytonaSandboxProvider(client, defaultProviderConfig)
      .createSandbox(prebuiltConfig)
      .catch((thrown: unknown) => thrown);

    // Unavailable is the classification that retires the image: the row is
    // failed and the next reconciliation rebuilds it.
    expect(error).toBeInstanceOf(PrebuiltImageUnavailableError);
    expect((error as Error).message).toContain(refusal.code);
  });

  it.each([
    ["the create is refused", new DaytonaApiError("unauthorized", 401, "UNAUTHORIZED")],
    ["a limit is reached", new DaytonaApiError("limit", 429, "LIMIT_EXCEEDED")],
    ["creates are rate-limited", new DaytonaApiError("slow down", 429, "RATE_LIMITED")],
  ])("keeps the image in rotation when %s", async (_case, failure) => {
    const client = createMockClient({
      createSandbox: async () => {
        throw failure;
      },
    });

    const error = await new DaytonaSandboxProvider(client, defaultProviderConfig)
      .createSandbox(prebuiltConfig)
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(SandboxProviderError);
    expect(error).not.toBeInstanceOf(PrebuiltImageUnavailableError);
  });

  it("does not blame the base image setting on a prebuilt image", async () => {
    const client = createMockClient({
      createSandbox: async () => {
        throw new DaytonaNotFoundError("image 'base-image-v1' not found", "IMAGE_NOT_FOUND");
      },
    });

    await expect(
      new DaytonaSandboxProvider(client, defaultProviderConfig).createSandbox(baseCreateConfig)
    ).rejects.toMatchObject({
      name: "SandboxProviderError",
      errorType: "permanent",
      message: "Failed to create Daytona sandbox: image 'base-image-v1' not found",
    });
  });

  it("keeps a created sandbox whose preview URLs cannot be issued", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const client = createMockClient({
      createSignedPreviewUrl: async () => {
        throw new DaytonaApiError("preview unavailable", 500);
      },
    });

    const result = await new DaytonaSandboxProvider(client, defaultProviderConfig).createSandbox({
      ...prebuiltConfig,
      codeServerEnabled: true,
      vncEnabled: true,
    });

    // The id is the only handle to the sandbox: it is returned rather than
    // dropped, and the sandbox is left running.
    expect(result.providerObjectId).toBe("daytona-sandbox-id");
    expect(result.codeServerUrl).toBeUndefined();
    expect(result.codeServerPassword).toBeUndefined();
    expect(result.vncAccess).toBeUndefined();
    expect(result.tunnelUrls).toBeUndefined();
    expect(client.deleteSandbox).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("daytona.preview_url_failed"));
  });
});
