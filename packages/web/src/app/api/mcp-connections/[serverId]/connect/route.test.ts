import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ bindingFetch: vi.fn<typeof fetch>() }));

vi.mock("next/headers", () => ({ headers: vi.fn(), cookies: vi.fn() }));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: async () => ({
    env: { CONTROL_PLANE_WORKER: { fetch: mocks.bindingFetch } },
  }),
}));

import { cookies, headers } from "next/headers";
import { POST } from "./route";

const params = { params: Promise.resolve({ serverId: "fac8fbbf27614394" }) };
const controlPlaneBody = {
  error: "mcp_reconnect_required",
  code: "mcp_reconnect_required",
  connectionUrl: "/settings?tab=mcp-connections",
};

// The same path the Cloudflare deployment takes: route -> relayJsonResponse ->
// controlPlaneUserFetch -> signed request over the control-plane service binding.
describe("POST /api/mcp-connections/[serverId]/connect through the service binding", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CONTROL_PLANE_URL", "https://control-plane.example");
    vi.stubEnv("SERVICE_AUTH_SECRET", "web-sig1-secret");
    vi.mocked(headers).mockResolvedValue(new Headers());
    vi.mocked(cookies).mockResolvedValue({
      getAll: () => [{ name: "__Secure-openinspect.session_token", value: "session.signature" }],
    } as never);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetAllMocks();
  });

  it("relays a control-plane 403 with its JSON body and request id", async () => {
    // Shaped like mcpErrorResponse, then finalizeRouteResponse in the control plane.
    mocks.bindingFetch.mockResolvedValue(
      new Response(JSON.stringify(controlPlaneBody), {
        status: 403,
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "private, no-store",
          "x-request-id": "3cc69483",
        },
      })
    );

    const response = await POST(
      new Request("http://localhost/api/mcp-connections/fac8fbbf27614394/connect", {
        method: "POST",
      }),
      params
    );

    expect(mocks.bindingFetch).toHaveBeenCalledOnce();
    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("x-request-id")).toBe("3cc69483");
    await expect(response.json()).resolves.toEqual(controlPlaneBody);
  });
});
