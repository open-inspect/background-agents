import type { BrowserApiPath } from "@/lib/browser-api-fetch";

/** Whose model provider connections a request manages: the workspace's or the signed-in user's. */
export type ConnectionScope = "workspace" | "personal";

const SCOPE_PARAM = "scope";

export function scopedApiPath(path: BrowserApiPath, scope: ConnectionScope): BrowserApiPath {
  return scope === "personal" ? `${path}?${SCOPE_PARAM}=personal` : path;
}

/**
 * The SWR key for one scope's `path`, null while it must not be read. A personal key also names the
 * signed-in user, so whoever signs in next never sees what was cached for them.
 */
export function scopedResourceKey(
  path: BrowserApiPath,
  scope: ConnectionScope,
  userId: string | undefined
): BrowserApiPath | [BrowserApiPath, string] | null {
  if (scope === "workspace") return path;
  return userId ? [scopedApiPath(path, scope), userId] : null;
}

/**
 * The control-plane path for the scope the browser asked for. The control plane authorizes each
 * scope, and limits personal routes to the signed-in user's own connections.
 */
export function controlPlaneScopedPath(path: string, searchParams: URLSearchParams): string {
  return searchParams.get(SCOPE_PARAM) === "personal" ? `/me${path}` : path;
}
