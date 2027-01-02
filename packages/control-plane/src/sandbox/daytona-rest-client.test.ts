/**
 * Unit tests for DaytonaRestClient.
 *
 * Tests URL construction, auth headers, request body building, error
 * classification, and timeout handling.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  DaytonaRestClient,
  DaytonaApiError,
  DaytonaCancelledError,
  daytonaBuildResourceName,
  daytonaToolboxTarget,
  isDaytonaV0Id,
  resolveDaytonaApiUrl,
  type DaytonaCreateSandboxParams,
  type DaytonaRestConfig,
} from "./daytona-rest-client";
import { RequestDeadlineError } from "./request-deadline";

// ==================== Helpers ====================

const SANDBOX_ID = "sbx_4kQ9vXn2LmRt7bYc8HsWdE-us-east-ash-1";

const defaultConfig: DaytonaRestConfig = {
  apiUrl: "https://daytona.test",
  apiKey: "test-api-key",
  baseSnapshot: "base-image-v1",
};

const createParams: DaytonaCreateSandboxParams = {
  name: "sandbox-123",
  image: "base-image-v1",
  idempotency_key: "key-1",
  env: { API_TOKEN: "user-secret-value" },
  labels: { key: "value" },
  memory_mib: 2048,
  persistent: true,
  lifecycle_policy: {
    timeout_seconds: 86400,
    on_timeout: "stop",
    idle_expiry_seconds: 7200,
    on_idle_timeout: "stop",
    wake_on_request: false,
  },
  create_timeout_seconds: 180,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function emptyResponse(status = 204): Response {
  return new Response(null, { status });
}

/** Daytona's error envelope, which every non-2xx response carries. */
function errorResponse(status: number, code: string, message: string): Response {
  return jsonResponse({ code, message, source: "DAYTONA_API" }, status);
}

/** Asserts the call failed with a Daytona API error and hands it back typed. */
async function rejectedApiError(promise: Promise<unknown>): Promise<DaytonaApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(DaytonaApiError);
    return error as DaytonaApiError;
  }
  return expect.unreachable("expected a DaytonaApiError");
}

let fetchSpy: ReturnType<typeof vi.fn>;

/** Method, URL and parsed body of the most recent request. */
function lastRequest(): { method: string; url: string; body: unknown } {
  const [url, init] = fetchSpy.mock.calls[fetchSpy.mock.calls.length - 1];
  return {
    method: init.method,
    url,
    body: init.body === undefined ? undefined : JSON.parse(init.body),
  };
}

beforeEach(() => {
  fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ==================== Tests ====================

describe("resolveDaytonaApiUrl", () => {
  it.each([undefined, "  ", "https://api.daytona.com", " https://api.daytona.com/ "])(
    "uses Daytona's v2 API for %j",
    (setting) => {
      expect(resolveDaytonaApiUrl(setting)).toBe("https://api.daytona.com");
    }
  );

  // v0 answers v2 paths with 404, which would read as "the sandbox is gone"
  // and replace every stopped session with a fresh one.
  it.each(["https://app.daytona.io/api", "https://daytona.example.com", "api.daytona.com", "/"])(
    "refuses any other address (%s)",
    (setting) => {
      expect(() => resolveDaytonaApiUrl(setting)).toThrow("upgrade-from-daytona-v0");
    }
  );
});

describe("DaytonaRestClient", () => {
  describe("constructor validation", () => {
    it("throws when apiUrl is missing", () => {
      expect(() => new DaytonaRestClient({ ...defaultConfig, apiUrl: "" })).toThrow(
        "requires apiUrl"
      );
    });

    it("throws when apiKey is missing", () => {
      expect(() => new DaytonaRestClient({ ...defaultConfig, apiKey: "" })).toThrow(
        "requires apiKey"
      );
    });

    // A deployment that has switched providers still finalizes and reclaims
    // the Daytona resources its last configuration created, so credentials
    // without a current base image must construct.
    it("constructs without a base image and refuses only creates", () => {
      const client = new DaytonaRestClient({ ...defaultConfig, baseSnapshot: "" });

      expect(() => client.requireBaseSnapshot()).toThrow("DAYTONA_BASE_SNAPSHOT is required");
      expect(new DaytonaRestClient(defaultConfig).requireBaseSnapshot()).toBe("base-image-v1");
    });

    it("strips trailing slashes from apiUrl", async () => {
      const client = new DaytonaRestClient({ ...defaultConfig, apiUrl: "https://api.test///" });
      fetchSpy.mockResolvedValue(jsonResponse({ id: "sb-1", status: "running" }));
      await client.getSandbox("sb-1");
      expect(lastRequest().url).toBe("https://api.test/sandboxes/sb-1");
    });
  });

  describe("auth headers", () => {
    it("sends Bearer token in Authorization header", async () => {
      const client = new DaytonaRestClient(defaultConfig);
      fetchSpy.mockResolvedValue(jsonResponse({ id: "sb-1", status: "running" }));

      await client.getSandbox("sb-1");

      const [, init] = fetchSpy.mock.calls[0];
      expect(init.headers).toEqual(
        expect.objectContaining({
          Authorization: "Bearer test-api-key",
          "Content-Type": "application/json",
        })
      );
    });
  });

  // One row per command and lookup: the request Daytona's v2 API documents.
  describe("requests", () => {
    const client = () => new DaytonaRestClient(defaultConfig);
    const target = { sandboxId: "sb-1", baseUrl: "https://toolbox.test/toolbox" };

    it.each<{
      name: string;
      response: unknown;
      call: () => Promise<unknown>;
      request: { method: string; url: string; body?: unknown };
      result?: unknown;
    }>([
      {
        name: "creates a sandbox",
        response: { id: SANDBOX_ID, status: "running", wait_cap_seconds: 3 },
        call: () => client().createSandbox(createParams),
        request: { method: "POST", url: "https://daytona.test/sandboxes", body: createParams },
        result: { id: SANDBOX_ID, status: "running" },
      },
      {
        name: "reads a sandbox",
        response: { id: "sb-1", status: "stopped", start_pending: false, version: 7 },
        call: () => client().getSandbox("sb-1"),
        request: { method: "GET", url: "https://daytona.test/sandboxes/sb-1" },
        result: { id: "sb-1", status: "stopped", start_pending: false, version: 7 },
      },
      {
        name: "waits for the exact stopped status",
        response: { id: "sb-1", status: "stopped" },
        call: () => client().getSandboxWhenStopped("sb-1"),
        request: {
          method: "GET",
          url: "https://daytona.test/sandboxes/sb-1?wait_exact=stopped&timeout_ms=20000",
        },
        result: { id: "sb-1", status: "stopped" },
      },
      {
        name: "starts a sandbox with a bound on its wait for capacity",
        response: { id: "sb-1", status: "assigned", start_pending: true, version: 12 },
        call: () => client().startSandbox("sb-1", 180),
        request: {
          method: "POST",
          url: "https://daytona.test/sandboxes/sb-1/start",
          body: { queue_timeout_seconds: 180 },
        },
        result: { version: 12 },
      },
      {
        name: "stops a sandbox",
        response: { id: "sb-1", status: "stopping" },
        call: () => client().stopSandbox("sb-1"),
        request: { method: "POST", url: "https://daytona.test/sandboxes/sb-1/stop" },
      },
      {
        name: "deletes a sandbox",
        response: { id: "sb-1", status: "deleting" },
        call: () => client().deleteSandbox("sb-1"),
        request: { method: "DELETE", url: "https://daytona.test/sandboxes/sb-1" },
      },
      {
        name: "signs a preview URL",
        response: { url: "https://8080-token.preview.test/", token: "token", expires_at: "" },
        call: () => client().createSignedPreviewUrl("sb-1", 8080, 3900),
        request: {
          method: "POST",
          url: "https://daytona.test/sandboxes/sb-1/ports/8080/signed-preview-urls",
          body: { expires_in_seconds: 3900 },
        },
        result: { url: "https://8080-token.preview.test/" },
      },
      {
        name: "captures a sandbox as an image",
        response: { id: "img_1", status: "pending" },
        call: () => client().captureImage("sb-1", "oi-image-abc"),
        request: {
          method: "POST",
          url: "https://daytona.test/sandboxes/sb-1/images",
          body: { name: "oi-image-abc" },
        },
      },
      {
        name: "looks an image up by name",
        response: { id: "img_1", name: "oi-image-abc", status: "ready", error: null },
        call: () => client().getImage("oi-image-abc"),
        request: { method: "GET", url: "https://daytona.test/images/oi-image-abc" },
        result: { id: "img_1", name: "oi-image-abc", status: "ready", error: null },
      },
      {
        name: "deletes an image",
        response: undefined,
        call: () => client().deleteImage("img_1"),
        request: { method: "DELETE", url: "https://daytona.test/images/img_1" },
      },
      {
        name: "starts a toolbox process that reads its stdin",
        response: { id: "p_1", state: "running" },
        call: () => client().startProcess(target, "python -m runtime"),
        request: {
          method: "POST",
          url: "https://toolbox.test/toolbox/sb-1/processes",
          body: { kind: "exec", shellCommand: "python -m runtime", stdin: "open" },
        },
        result: { id: "p_1" },
      },
      {
        name: "writes all of a process's stdin and closes it",
        response: undefined,
        call: () => client().writeProcessInput(target, "p_1", '{"version":1}\n'),
        request: {
          method: "POST",
          url: "https://toolbox.test/toolbox/sb-1/processes/p_1/stdin",
          body: { data: '{"version":1}\n', eof: true },
        },
      },
      {
        name: "reports a process's exit",
        response: { exitCode: 1, reason: "exited" },
        call: () => client().waitForProcess(target, "p_1", 3000),
        request: {
          method: "GET",
          url: "https://toolbox.test/toolbox/sb-1/processes/p_1/wait?timeoutMs=3000",
        },
        result: { exitCode: 1 },
      },
      {
        name: "reports a process that still runs without an exit code",
        response: { reason: "timed_out" },
        call: () => client().waitForProcess(target, "p_1", 3000),
        request: {
          method: "GET",
          url: "https://toolbox.test/toolbox/sb-1/processes/p_1/wait?timeoutMs=3000",
        },
        result: {},
      },
    ])("$name", async ({ response, call, request, result }) => {
      fetchSpy.mockResolvedValue(response === undefined ? emptyResponse() : jsonResponse(response));

      await expect(call()).resolves.toEqual(result);

      expect(lastRequest()).toEqual({ body: undefined, ...request });
    });

    it("searches sandboxes by a JSON object of labels", async () => {
      fetchSpy.mockResolvedValue(
        jsonResponse({ sandboxes: [{ id: "sb-1", status: "running" }], total: 1 })
      );

      await expect(client().findSandboxesByLabels({ build: "imgb-1" })).resolves.toEqual([
        { id: "sb-1", status: "running" },
      ]);

      const url = new URL(lastRequest().url);
      expect(url.pathname).toBe("/sandboxes/search");
      expect(JSON.parse(url.searchParams.get("labels") ?? "")).toEqual({ build: "imgb-1" });
    });

    it("collects every page of an image search", async () => {
      fetchSpy
        .mockResolvedValueOnce(
          jsonResponse({ images: [{ id: "img_1", status: "ready" }], next_cursor: "page-2" })
        )
        .mockResolvedValueOnce(
          jsonResponse({ images: [{ id: "img_2", status: "ready" }], next_cursor: null })
        );

      const images = await client().searchImages({ name_prefix: "base-" });

      expect(images.map((image) => image.id)).toEqual(["img_1", "img_2"]);
      expect(fetchSpy.mock.calls.map(([url]) => url)).toEqual([
        "https://daytona.test/images/search?name_prefix=base-&limit=200",
        "https://daytona.test/images/search?name_prefix=base-&limit=200&cursor=page-2",
      ]);
    });

    it("stops an image search whose cursor does not advance", async () => {
      fetchSpy.mockImplementation(async () =>
        jsonResponse({ images: [{ id: "img_1", status: "ready" }], next_cursor: "same" })
      );

      await expect(client().searchImages({ name_prefix: "base-" })).rejects.toThrow(
        "Invalid Daytona pagination response"
      );
      expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
  });

  // Endpoints that return a value must produce one or fail. A success that
  // carries no parsable body used to fall through as `undefined`, handing
  // callers a value that violated the declared return type.
  describe("required response bodies", () => {
    it.each([
      ["no body", () => emptyResponse(200)],
      ["a non-JSON body", () => new Response("OK", { status: 200 })],
      ["truncated JSON", () => new Response('{"id": ', { status: 200 })],
      ["a sandbox without its status", () => jsonResponse({ id: "sb-1" })],
    ])("rejects a success with %s", async (_case, response) => {
      const client = new DaytonaRestClient(defaultConfig);
      fetchSpy.mockResolvedValue(response());

      await expect(client.getSandbox("sb-1")).rejects.toMatchObject({
        name: "DaytonaApiError",
        message: "Invalid Daytona API response",
      });
    });

    it("parses a JSON body that arrives without a JSON content type", async () => {
      const client = new DaytonaRestClient(defaultConfig);
      fetchSpy.mockResolvedValue(
        new Response(JSON.stringify({ id: "sb-1", status: "running" }), { status: 200 })
      );

      await expect(client.getSandbox("sb-1")).resolves.toEqual({ id: "sb-1", status: "running" });
    });

    it("keeps an unexpected optional field from failing the lifecycle read", async () => {
      const client = new DaytonaRestClient(defaultConfig);
      fetchSpy.mockResolvedValue(
        jsonResponse({
          id: "sb-1",
          status: "a-status-from-the-future",
          labels: [],
          version: "7",
          lifecycle_policy: "none",
        })
      );

      await expect(client.getSandbox("sb-1")).resolves.toEqual({
        id: "sb-1",
        status: "a-status-from-the-future",
      });
    });
  });

  describe("error reporting", () => {
    it("carries the status and Daytona's own code and explanation", async () => {
      const client = new DaytonaRestClient(defaultConfig);
      fetchSpy.mockResolvedValue(
        errorResponse(429, "LIMIT_EXCEEDED", "concurrent sandbox limit reached")
      );

      const error = await rejectedApiError(client.getSandbox("sb-1"));

      expect(error).toMatchObject({ status: 429, code: "LIMIT_EXCEEDED" });
      expect(error.message).toBe(
        "Daytona API error 429 on GET /sandboxes/sb-1: LIMIT_EXCEEDED: concurrent sandbox limit reached"
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it("reports a 404 as its own error, with the code that says what is missing", async () => {
      const client = new DaytonaRestClient(defaultConfig);
      fetchSpy.mockResolvedValue(errorResponse(404, "IMAGE_NOT_FOUND", "image not found"));

      await expect(client.createSandbox(createParams)).rejects.toMatchObject({
        name: "DaytonaNotFoundError",
        code: "IMAGE_NOT_FOUND",
      });
    });

    it("copes with an error that is not Daytona's envelope", async () => {
      const client = new DaytonaRestClient(defaultConfig);
      fetchSpy.mockResolvedValue(new Response("bad gateway", { status: 502 }));

      await expect(client.getSandbox("sb-1")).rejects.toMatchObject({
        name: "DaytonaApiError",
        status: 502,
        code: undefined,
        message: "Daytona API error 502 on GET /sandboxes/sb-1: bad gateway",
      });
    });

    it("never puts the create environment on the error", async () => {
      const client = new DaytonaRestClient(defaultConfig);
      fetchSpy.mockResolvedValue(
        errorResponse(400, "BAD_REQUEST", "env API_TOKEN=user-secret-value is invalid")
      );

      const error = await rejectedApiError(client.createSandbox(createParams));

      expect(error.message).toContain("env API_TOKEN=[redacted] is invalid");
      expect(error.message).not.toContain("user-secret-value");
    });

    it("never puts a secret-bearing toolbox request's response on the error", async () => {
      const client = new DaytonaRestClient(defaultConfig);
      fetchSpy.mockResolvedValue(errorResponse(400, "BAD_REQUEST", "bad stdin: super-secret"));

      const error = await rejectedApiError(
        client.writeProcessInput(
          { sandboxId: "sb-1", baseUrl: "https://toolbox.test" },
          "p_1",
          "super-secret"
        )
      );

      expect(error.message).toBe(
        "Daytona API error 400 on POST /sb-1/processes/p_1/stdin: BAD_REQUEST"
      );
    });

    it("truncates a long provider body and redacts the API key out of it", async () => {
      const client = new DaytonaRestClient(defaultConfig);
      fetchSpy.mockResolvedValue(
        new Response(`bearer test-api-key rejected ${"x".repeat(1000)}`, { status: 500 })
      );

      const error = await rejectedApiError(client.getSandbox("sb-1"));

      expect(error.message).not.toContain("test-api-key");
      expect(error.message).toContain("[redacted]");
      expect(error.message.length).toBeLessThan(400);
      expect(error.message.endsWith("...")).toBe(true);
    });
  });

  describe("timeout handling", () => {
    beforeEach(() => {
      fetchSpy.mockImplementation(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            const abort = () => reject(init.signal?.reason);
            if (init.signal?.aborted) abort();
            init.signal?.addEventListener("abort", abort);
          })
      );
    });

    it("ends a request at its own deadline", async () => {
      vi.useFakeTimers();
      const client = new DaytonaRestClient(defaultConfig);

      const outcome = expect(client.getSandbox("sb-1")).rejects.toBeInstanceOf(
        RequestDeadlineError
      );
      await vi.advanceTimersByTimeAsync(15_000);

      await outcome;
    });

    it("reports the caller's own abort as a cancelled operation", async () => {
      const client = new DaytonaRestClient(defaultConfig);

      await expect(
        client.deleteSandbox("sb-1", AbortSignal.abort(new DOMException("late", "TimeoutError")))
      ).rejects.toBeInstanceOf(DaytonaCancelledError);
    });
  });
});

describe("daytonaToolboxTarget", () => {
  const sandbox = (toolbox_proxy_url?: string | null) => ({
    id: "sb-1",
    status: "running",
    toolbox_proxy_url,
  });

  it("uses the proxy URL the sandbox reported", () => {
    expect(daytonaToolboxTarget(sandbox("https://toolbox.test/toolbox/"))).toEqual({
      sandboxId: "sb-1",
      baseUrl: "https://toolbox.test/toolbox",
    });
  });

  it.each([undefined, null, "", "toolbox.test"])(
    "refuses a missing or unusable URL (%s)",
    (url) => {
      expect(() => daytonaToolboxTarget(sandbox(url))).toThrow(
        "did not report a valid toolbox URL"
      );
    }
  );

  // Every toolbox request carries the API key in its Authorization header. A
  // proxy URL can itself carry a signed token, so the refusal never names it.
  it("refuses a plaintext URL without repeating it", () => {
    expect(() => daytonaToolboxTarget(sandbox("http://toolbox.test/tok-abcdef"))).toThrow(
      /^Daytona toolbox URL must use https, not http$/
    );
  });
});

describe("isDaytonaV0Id", () => {
  it("tells v0 ids from v2 ids and image names", () => {
    expect(isDaytonaV0Id("b47eac87-8ed2-43d0-bda9-6ce10bbf6e20")).toBe(true);
    expect(isDaytonaV0Id(SANDBOX_ID)).toBe(false);
    expect(isDaytonaV0Id("img_7fJk2mQpXv9dLc3RtY")).toBe(false);
    expect(isDaytonaV0Id("oi-image-0123456789abcdef01234567")).toBe(false);
  });
});

describe("daytonaBuildResourceName", () => {
  it("derives a bounded provider-safe name from the build id alone", async () => {
    const name = await daytonaBuildResourceName("source", "imgb-acme-repo-1757000000000-ab12");

    expect(name).toMatch(/^oi-source-[0-9a-f]{24}$/);
    expect(name.length).toBeLessThanOrEqual(40);
  });

  it("is stable per build and distinct per kind", async () => {
    const buildId = "imgb-acme-repo-1757000000000-ab12";

    await expect(daytonaBuildResourceName("source", buildId)).resolves.toBe(
      await daytonaBuildResourceName("source", buildId)
    );
    await expect(daytonaBuildResourceName("image", buildId)).resolves.not.toBe(
      await daytonaBuildResourceName("source", buildId)
    );
  });

  it("stays inside the charset for nested owners and long identities", async () => {
    const nested = await daytonaBuildResourceName(
      "image",
      `imgb-${"group/subgroup/deep".repeat(20)}-1757000000000-ab12`
    );

    expect(nested).toMatch(/^[a-z0-9-]+$/);
    expect(nested.length).toBeLessThanOrEqual(40);
  });

  it("gives distinct builds distinct names", async () => {
    const names = await Promise.all([
      daytonaBuildResourceName("source", "imgb-acme-repo-1757000000000-ab12"),
      daytonaBuildResourceName("source", "imgb-acme-repo-1757000000000-ab13"),
      daytonaBuildResourceName("source", "imgb-acme-other-1757000000000-ab12"),
    ]);

    expect(new Set(names).size).toBe(3);
  });
});
