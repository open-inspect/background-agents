import type { McpOAuthProfile } from "@open-inspect/shared/types/integrations";
import { McpServerValidationError, type McpOAuthProfileResolver } from "../db/mcp-servers";
import { mcpDestination, sameUrl } from "./destination";
import { McpError } from "./errors";
import { protectedResourceMetadata, protectedResourceSchema, type McpFetch } from "./oauth";

const PUBLIC_ENDPOINTS_MESSAGE = "Managed MCP requires public HTTPS endpoints";

function publicHttps(value: string): boolean {
  try {
    mcpDestination(value);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the issuer/resource pin for a user-OAuth server from its RFC 9728 protected-resource
 * metadata, so an administrator only enters the server URL.
 *
 * The advertised `resource` must be the server URL. When the metadata lists several authorization
 * servers, the first usable one is pinned, unless an explicit profile names another listed one. An
 * explicit profile is only ever checked against the metadata, never trusted over it, and the pin
 * always takes the advertised spelling (`https://host` and `https://host/` are the same endpoint). Failures are
 * validation errors worded for the administrator who is saving the server.
 */
export function createOAuthProfileResolver(
  fetcher: McpFetch = (request) => fetch(request)
): McpOAuthProfileResolver {
  return async (serverUrl: string, supplied: McpOAuthProfile | null) => {
    let resource: URL;
    try {
      resource = mcpDestination(serverUrl);
    } catch {
      throw new McpServerValidationError(PUBLIC_ENDPOINTS_MESSAGE);
    }
    const wellKnown = `${resource.origin}/.well-known/oauth-protected-resource`;

    let raw: unknown;
    try {
      raw = await protectedResourceMetadata(fetcher, resource);
    } catch (error) {
      throw new McpServerValidationError(
        error instanceof McpError && error.code === "mcp_reconnect_required"
          ? `${resource.origin} does not publish OAuth protected-resource metadata for this URL (looked under ${wellKnown}). Check the server URL, or use a different authentication mode.`
          : `Could not read the OAuth protected-resource metadata at ${wellKnown}. Check that the server is reachable, then try again.`
      );
    }
    const parsed = protectedResourceSchema.safeParse(raw);
    if (!parsed.success) {
      throw new McpServerValidationError(
        `The OAuth protected-resource metadata at ${wellKnown} is invalid: it must name a resource and a list of authorization servers`
      );
    }
    const metadata = parsed.data;

    if (!sameUrl(metadata.resource, resource.href)) {
      throw new McpServerValidationError(
        `The server's OAuth metadata names the resource ${metadata.resource}, which is not the server URL ${serverUrl}. Enter the URL the server advertises.`
      );
    }
    if (!publicHttps(metadata.resource))
      throw new McpServerValidationError(PUBLIC_ENDPOINTS_MESSAGE);

    const issuers = metadata.authorization_servers.filter(publicHttps);
    if (issuers.length === 0) {
      throw new McpServerValidationError(
        "The server's OAuth metadata lists no authorization server on a public HTTPS endpoint"
      );
    }

    if (supplied) {
      if (!sameUrl(supplied.resource, metadata.resource)) {
        throw new McpServerValidationError(
          `OAuth resource must be ${metadata.resource}, the resource the server advertises`
        );
      }
      const issuer = issuers.find((advertised) => sameUrl(advertised, supplied.issuer));
      if (!issuer) {
        throw new McpServerValidationError(
          `OAuth issuer ${supplied.issuer} is not one the server advertises (${issuers.join(", ")})`
        );
      }
      return { issuer, resource: metadata.resource };
    }
    return { issuer: issuers[0], resource: metadata.resource };
  };
}
