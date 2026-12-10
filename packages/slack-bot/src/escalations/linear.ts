import {
  DESCRIPTION_SOURCE,
  ESCALATED_LABEL,
  ESCALATION_KIND_MARKER,
  SIZED_MARKER,
  extractRecommendation,
  recommendationHash,
  type ButtonValue,
  type Disposition,
} from "./core";
import type { Env } from "../types";

const LINEAR_URL = "https://api.linear.app/graphql";

interface LinearComment {
  id: string;
  body: string;
  createdAt: string;
  user: { id: string; app: boolean } | null;
}

interface LinearIssue {
  id: string;
  identifier: string;
  url: string;
  description: string | null;
  createdAt: string;
  labels: { nodes: { id: string; name: string }[] };
  assignee: { id: string } | null;
  team: { states: { nodes: { id: string; name: string; type: string }[] } };
  comments: { nodes: LinearComment[] };
}

export interface LinearUser {
  id: string;
  name: string;
}

async function gql<T>(authorization: string, query: string, variables: object): Promise<T> {
  const res = await fetch(LINEAR_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: authorization },
    body: JSON.stringify({ query, variables }),
  });
  const json = (await res.json()) as { data?: T; errors?: { message: string }[] };
  if (!res.ok || json.errors?.length || !json.data) {
    throw new Error(`linear ${res.status}: ${json.errors?.[0]?.message ?? "no data"}`);
  }
  return json.data;
}

const TOKEN_URL = "https://api.linear.app/oauth/token";
// Same grant and expiry skew as packages/linear-bot (utils/linear-oauth.ts), which is not importable here.
const TOKEN_SCOPE = "read,write";
const TOKEN_EXPIRY_SKEW_MS = 5 * 60 * 1000;
const TOKEN_REQUEST_TIMEOUT_MS = 5_000;
const TOKEN_CACHE_KEY = "esc:linear-app-token";

/** The Slack-decisions app's access token: cached in KV, re-issued by client_credentials before it expires. */
async function appToken(env: Env): Promise<string> {
  const cached = await env.SLACK_KV.get(TOKEN_CACHE_KEY, "json");
  const hit = cached as { accessToken?: string; expiresAt?: number } | null;
  if (hit?.accessToken && hit.expiresAt && Date.now() < hit.expiresAt - TOKEN_EXPIRY_SKEW_MS) {
    return hit.accessToken;
  }
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: env.FLEET_LINEAR_CLIENT_ID ?? "",
      client_secret: env.FLEET_LINEAR_CLIENT_SECRET ?? "",
      scope: TOKEN_SCOPE,
    }),
    signal: AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT_MS),
  });
  const json = (await res.json().catch(() => null)) as {
    access_token?: string;
    token_type?: string;
    expires_in?: number;
  } | null;
  if (
    !res.ok ||
    !json?.access_token ||
    json.token_type?.toLowerCase() !== "bearer" ||
    !json.expires_in ||
    json.expires_in * 1000 <= TOKEN_EXPIRY_SKEW_MS
  ) {
    throw new Error(`linear client_credentials refused (${res.status})`);
  }
  const expiresAt = Date.now() + json.expires_in * 1000;
  await env.SLACK_KV.put(
    TOKEN_CACHE_KEY,
    JSON.stringify({ accessToken: json.access_token, expiresAt }),
    { expirationTtl: Math.floor(json.expires_in) }
  );
  return json.access_token;
}

// Reads use the optional read-only key when one is set (a personal API key goes bare), and otherwise
// the Slack-decisions app's own token, so no person's key is needed; writes always use the app token.
const read = async <T>(env: Env, query: string, variables: object) =>
  gql<T>(env.FLEET_LINEAR_API_KEY || `Bearer ${await appToken(env)}`, query, variables);
const write = async <T>(env: Env, query: string, variables: object) =>
  gql<T>(`Bearer ${await appToken(env)}`, query, variables);

/** The active, non-app Linear user with this email, or null. */
export async function findLinearUser(env: Env, email: string): Promise<LinearUser | null> {
  const data = await read<{ users: { nodes: LinearUser[] } }>(
    env,
    `query($email: String!) { users(filter: { email: { eq: $email }, active: { eq: true }, app: { eq: false } }) { nodes { id name } } }`,
    { email }
  );
  return data.users.nodes[0] ?? null;
}

export async function readIssue(env: Env, id: string): Promise<LinearIssue | null> {
  const data = await read<{ issue: LinearIssue | null }>(
    env,
    `query($id: String!) { issue(id: $id) {
      id identifier url description createdAt
      labels(first: 100) { nodes { id name } }
      assignee { id }
      team { states(first: 100) { nodes { id name type } } }
      comments(first: 250) { nodes { id body createdAt user { id app } } }
    } }`,
    { id }
  );
  return data.issue;
}

export type Standing =
  | {
      ok: true;
      issue: LinearIssue;
      recommendation: string;
      hasSizing: boolean;
      /** A decision comment this app already wrote for the same click, left by a half-finished write. */
      comments: LinearComment[];
    }
  | { ok: false; reason: "gone" | "not_escalated" | "changed" | "answered" };

/** Whether the escalation the message showed still stands, re-read from Linear at click time. */
export async function standing(issue: LinearIssue | null, button: ButtonValue): Promise<Standing> {
  if (!issue) return { ok: false, reason: "gone" };
  if (!issue.labels.nodes.some((label) => label.name === ESCALATED_LABEL)) {
    return { ok: false, reason: "not_escalated" };
  }
  const comments = [...issue.comments.nodes].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const newest = comments.filter((c) => c.body.includes(ESCALATION_KIND_MARKER)).at(-1);
  const source = newest ?? {
    id: DESCRIPTION_SOURCE,
    body: issue.description ?? "",
    createdAt: issue.createdAt,
  };
  if (!source.body.includes(ESCALATION_KIND_MARKER)) return { ok: false, reason: "changed" };
  // The message was posted for one escalation: a newer or rewritten one is a different question.
  if (source.id !== button.c) return { ok: false, reason: "changed" };
  const recommendation = extractRecommendation(source.body);
  if ((await recommendationHash(recommendation)) !== button.h) {
    return { ok: false, reason: "changed" };
  }
  const after = comments.filter((c) => c.createdAt > source.createdAt);
  if (after.some((c) => c.user && !c.user.app)) return { ok: false, reason: "answered" };
  return {
    ok: true,
    issue,
    recommendation,
    hasSizing: comments.some((c) => c.body.includes(SIZED_MARKER)),
    comments: after,
  };
}

export async function commentOnIssue(env: Env, issueId: string, body: string): Promise<void> {
  const data = await write<{ commentCreate: { success: boolean } }>(
    env,
    `mutation($issueId: String!, $body: String!) { commentCreate(input: { issueId: $issueId, body: $body }) { success } }`,
    { issueId, body }
  );
  if (!data.commentCreate.success) throw new Error("linear commentCreate refused");
}

async function agentId(env: Env, name: string): Promise<string> {
  const data = await write<{ users: { nodes: { id: string }[] } }>(
    env,
    `query($name: String!) { users(filter: { name: { eq: $name }, app: { eq: true } }) { nodes { id } } }`,
    { name }
  );
  const id = data.users.nodes[0]?.id;
  if (!id) throw new Error(`linear has no agent ${name}`);
  return id;
}

/** The one issueUpdate of a disposition: label off, assignee restated, delegate set or cleared. */
export async function applyDisposition(
  env: Env,
  issue: LinearIssue,
  disposition: Disposition
): Promise<void> {
  const label = issue.labels.nodes.find((l) => l.name === ESCALATED_LABEL);
  const input: Record<string, unknown> = {
    // Delegating can make the delegator the assignee, so the current one is restated.
    assigneeId: issue.assignee?.id ?? null,
    removedLabelIds: label ? [label.id] : [],
  };
  if (disposition === "close-canceled") {
    const states = issue.team.states.nodes;
    const canceled =
      states.find((s) => s.name === "Canceled") ?? states.find((s) => s.type === "canceled");
    if (!canceled) throw new Error("linear team has no Canceled state");
    input.stateId = canceled.id;
    input.delegateId = null;
  } else {
    input.delegateId = await agentId(
      env,
      disposition === "requeue-implementer" ? "agent-implementer" : "agent-triage"
    );
  }
  const data = await write<{ issueUpdate: { success: boolean } }>(
    env,
    `mutation($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success } }`,
    { id: issue.id, input }
  );
  if (!data.issueUpdate.success) throw new Error("linear issueUpdate refused");
}
