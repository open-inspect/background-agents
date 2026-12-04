import { formatHttpStatus } from "@/lib/http-status";

const MAX_CODE_LENGTH = 64;

type McpConnectionAction = "connect" | "disconnect";

const CODE_MESSAGES: Record<string, (name: string, verb: McpConnectionAction) => string> = {
  mcp_denied: (name) =>
    `Open Inspect can't connect ${name} for your account. Ask an administrator to check that ${name} is enabled for personal connections.`,
  mcp_reconnect_required: (name) =>
    `${name} rejected the authorization request, or your connection to it has expired. Try again, and contact your administrator if it keeps happening.`,
  mcp_unavailable: (name) =>
    `${name} is not responding to Open Inspect right now. Try again in a moment; if it keeps failing, ask your administrator to check the server.`,
  mcp_unsupported: (name) =>
    `${name} can't be connected with the current setup, for example because it uses an unsupported authorization method or this deployment does not use HTTPS. Contact your administrator.`,
  mcp_connection_required: (name) => `Connect ${name} to your account first.`,
  mcp_disconnected: (name) => `${name} is disconnected. Connect it again to continue.`,
};

function statusMessage(status: number, name: string, verb: McpConnectionAction): string {
  switch (status) {
    case 401:
      return "Your Open Inspect session has expired. Sign in again and retry.";
    case 403:
      return `Open Inspect refused to ${verb} ${name} (${formatHttpStatus(status)}). Contact your administrator.`;
    case 404:
      return `${name} was not found. It may have been removed; refresh the page and try again.`;
    case 429:
      return "Too many attempts. Wait a moment and try again.";
    default:
      return status >= 500
        ? `Could not ${verb} ${name} because the service is unavailable (${formatHttpStatus(status)}). Try again shortly.`
        : `Could not ${verb} ${name} (${formatHttpStatus(status)}). Contact your administrator.`;
  }
}

async function readErrorCode(response: Response): Promise<string | undefined> {
  try {
    const body: unknown = JSON.parse(await response.text());
    const code =
      typeof body === "object" && body !== null ? (body as { code?: unknown }).code : null;
    return typeof code === "string" && code ? code.slice(0, MAX_CODE_LENGTH) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The user-facing message for a failed MCP connection request. The body is read only for its
 * `code`; an empty or non-JSON body (a proxy or edge layer can drop or replace it) falls back to
 * the HTTP status. The `x-request-id` header is appended so an administrator can find the request
 * in the control-plane logs.
 */
export async function describeMcpConnectionFailure(
  response: Response,
  { serverName, action }: { serverName: string; action: McpConnectionAction }
): Promise<string> {
  const code = await readErrorCode(response);
  const known = code ? CODE_MESSAGES[code] : undefined;
  const message = known
    ? known(serverName, action)
    : code
      ? `Could not ${action} ${serverName}: unexpected error "${code}" (${formatHttpStatus(response.status)}).`
      : statusMessage(response.status, serverName, action);
  const requestId = response.headers.get("x-request-id");
  return requestId ? `${message} Request ID: ${requestId}` : message;
}
