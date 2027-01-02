/**
 * Bitbucket Cloud source control provider implementation.
 *
 * Implements the SourceControlProvider interface for bitbucket.org using a
 * repository, project, or workspace access token for authentication.
 */

import { z } from "zod";
import type { InstallationRepository } from "@open-inspect/shared/types/repository-catalog";
import type { PullRequestStatus } from "@open-inspect/shared/types/artifacts";
import { parseRepositoryFullName } from "@open-inspect/shared/types/repositories";
import type {
  SourceControlProvider,
  SourceControlAuthContext,
  GetRepositoryConfig,
  ListBranchesContext,
  ListBranchesResult,
  RepositoryAccessResult,
  RepositoryInfo,
  CreatePullRequestConfig,
  CreatePullRequestResult,
  GetPullRequestConfig,
  PullRequestSnapshot,
  BuildManualPullRequestUrlConfig,
  BuildGitPushSpecConfig,
  GitPushSpec,
  GitPushAuthContext,
  CredentialHelperAuth,
  CredentialScope,
  ResolvedCommit,
  RepositoryTree,
  RepositoryTreeEntry,
} from "../types";
import {
  readResponseBytesWithinLimit,
  responseBodyError,
  SourceControlProviderError,
  parseProviderResponse,
} from "../errors";
import { listBranchesWithCache } from "../branch-cache";
import type { BitbucketProviderConfig } from "./types";
import { USER_AGENT } from "./constants";

/** Bitbucket Cloud API base URL. */
const BITBUCKET_API_BASE = "https://api.bitbucket.org/2.0";

/** Default pagelen for paginated Bitbucket API requests (Bitbucket API maximum). */
const PAGE_LENGTH = 100;

/**
 * Pages of a recursive source listing to follow before reporting truncation.
 * Bounds the work one import can force; skill directories are far smaller.
 */
const MAX_TREE_PAGES = 20;

/** Directory levels a recursive source listing descends before reporting truncation. */
const MAX_TREE_DEPTH = 20;

/** Status Bitbucket answers with when a recursive source listing times out. */
const LISTING_TIMEOUT_STATUS = 555;

/** Timeout for a Bitbucket API request, including reading its response body. */
const BITBUCKET_FETCH_TIMEOUT_MS = 15_000;

/** The API does not report an access token's expiry, so bound how long a helper caches it. */
const BITBUCKET_CREDENTIAL_HELPER_TTL_MS = 60 * 60 * 1000;

/** Username Bitbucket requires for git over HTTPS with an access token. */
const BITBUCKET_GIT_USERNAME = "x-token-auth";

/** Bits to drop from the leading 64 bits of a digest to leave 53. */
const REPOSITORY_ID_EXCESS_BITS = 11n;

/** A complete commit hash, as opposed to the abbreviated form. */
const FULL_COMMIT_HASH = /^[0-9a-f]{40}$/;

/** URL-encode one path segment, refusing dot segments that URL parsing would resolve away. */
function encodeSegment(segment: string): string {
  if (segment === "." || segment === "..") {
    throw new SourceControlProviderError(`Invalid path segment '${segment}'`, "permanent", 400);
  }
  return encodeURIComponent(segment);
}

/** URL-encode a repository-relative path while preserving its separators. */
function encodeSourcePath(path: string): string {
  return path.split("/").map(encodeSegment).join("/");
}

/** The bare, lowercase form of a UUID, for comparing and hashing. The API needs the braces. */
function normalizeUuid(uuid: string): string {
  return uuid.replace(/[{}]/g, "").toLowerCase();
}

/** The form of a UUID the API accepts. */
function bracedUuid(uuid: string): string {
  return `{${normalizeUuid(uuid)}}`;
}

/**
 * Derive the numeric repository ID that storage and credential scopes key on.
 *
 * Bitbucket identifies repositories only by UUID. The ID is the leading 53 bits
 * of the UUID's SHA-256, the widest value a JavaScript number holds exactly, so
 * collisions stay negligible. IDs are persisted: changing this derivation would
 * orphan stored rows.
 */
export async function deriveBitbucketRepositoryId(uuid: string): Promise<number> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(normalizeUuid(uuid))
  );
  const id = Number(new DataView(digest).getBigUint64(0) >> REPOSITORY_ID_EXCESS_BITS);
  if (id === 0) {
    throw new SourceControlProviderError(
      `Cannot derive a repository ID from Bitbucket UUID ${uuid}`,
      "permanent"
    );
  }
  return id;
}

/** Bitbucket pull-request state fields as the REST API reports them. */
interface BitbucketPullRequestStateFields {
  state: "OPEN" | "MERGED" | "DECLINED" | "SUPERSEDED";
  draft?: boolean | null;
}

/**
 * Pure mapping from Bitbucket's pull-request state fields to the stored status.
 * Terminal states win over a stale draft flag (isDraft is only meaningful while
 * open). Shared by createPullRequest (user-authed) and getPullRequest (app-authed).
 */
export function deriveBitbucketPullRequestStatus(
  data: BitbucketPullRequestStateFields
): PullRequestStatus {
  if (data.state === "MERGED") return { lifecycleState: "merged", isDraft: false };
  if (data.state === "DECLINED" || data.state === "SUPERSEDED") {
    return { lifecycleState: "closed", isDraft: false };
  }
  return { lifecycleState: "open", isDraft: data.draft === true };
}

const bitbucketLinkSchema = z.object({ href: z.string() });

/**
 * Wire schema of a Bitbucket pull request, limited to the fields we read.
 * `state` is a strict enum — an unexpected value is schema drift and fails
 * the parse rather than being coerced into an apparently-valid status.
 */
const bitbucketPullRequestSchema = z.object({
  id: z.number().int(),
  state: z.enum(["OPEN", "MERGED", "DECLINED", "SUPERSEDED"]),
  draft: z.boolean().nullable().optional(),
  source: z.object({
    branch: z.object({ name: z.string() }),
    commit: z.object({ hash: z.string() }).nullable().optional(),
  }),
  destination: z.object({
    branch: z.object({ name: z.string() }),
    repository: z.object({ uuid: z.string() }).nullable().optional(),
  }),
  links: z.object({ html: bitbucketLinkSchema, self: bitbucketLinkSchema }),
  created_on: z.string().optional(),
  updated_on: z.string().optional(),
  closed_on: z.string().nullable().optional(),
});

type BitbucketPullRequest = z.infer<typeof bitbucketPullRequestSchema>;

/**
 * Wire shape of a Bitbucket repository, limited to fields used downstream.
 * `full_name` carries the workspace and repository slugs; `name` is a display
 * name. `mainbranch` is null for an empty repository.
 */
const bitbucketRepositorySchema = z.object({
  uuid: z.string().min(1),
  full_name: z.string().transform((fullName, ctx) => {
    const repository = parseRepositoryFullName(fullName);
    if (!repository) {
      ctx.addIssue({ code: "custom", message: "Expected workspace/repo_slug" });
      return z.NEVER;
    }
    return { owner: repository.repoOwner, name: repository.repoName, fullName };
  }),
  is_private: z.boolean(),
  description: z.string().nullable().optional(),
  mainbranch: z.object({ name: z.string() }).nullable().optional(),
});

type BitbucketRepository = z.infer<typeof bitbucketRepositorySchema>;

const REPOSITORY_FIELDS = ["uuid", "full_name", "is_private", "description", "mainbranch.name"];

/** Wire shape of a Bitbucket branch, limited to the target commit. */
const bitbucketBranchHeadSchema = z.object({ target: z.object({ hash: z.string().min(1) }) });

/** Wire shape of a commit in a listing, limited to its hash. */
const bitbucketCommitSchema = z.object({ hash: z.string().min(1) });

/** Wire shape of a repository in a listing that only asks for identities. */
const bitbucketRepositoryIdentitySchema = z.object({ uuid: z.string().min(1) });

/** Wire shape of a pull request in a listing that only asks for identities. */
const bitbucketPullRequestIdentitySchema = z.object({ id: z.number().int() });

/** Wire shape of a branch in a listing. */
const bitbucketBranchSchema = z.object({ name: z.string() });

/** Wire shape of one source listing entry; only files report attributes and a size. */
const bitbucketSourceEntrySchema = z.object({
  path: z.string(),
  type: z.string(),
  attributes: z.array(z.string()).optional(),
  size: z.number().int().nonnegative().nullable().optional(),
});

/** Wire shape of a source path's metadata, limited to what kind of entry it is. */
const bitbucketSourceMetadataSchema = z.object({ type: z.string() });

/** Bitbucket's pagination envelope; `next` is absent on the last page. */
function pageSchema<Item extends z.ZodType>(item: Item) {
  return z.object({ values: z.array(item), next: z.string().optional() });
}

/** Classify a source listing entry; symlinks and submodules are unsupported. */
function classifySourceEntry(type: string, attributes: string[]): RepositoryTreeEntry["type"] {
  if (attributes.includes("link") || attributes.includes("subrepository")) return "other";
  if (type === "commit_directory") return "directory";
  return type === "commit_file" ? "file" : "other";
}

/** Bitbucket exposes no blob IDs, so a commit-pinned path stands in for one. */
function buildBlobId(commitSha: string, path: string): string {
  return `${commitSha}:${path}`;
}

function parseBlobId(blobId: string): { commitSha: string; path: string } {
  const separator = blobId.indexOf(":");
  const commitSha = blobId.slice(0, Math.max(separator, 0));
  const path = blobId.slice(separator + 1);
  if (!commitSha || !path) {
    throw new SourceControlProviderError(`Invalid Bitbucket blob ID '${blobId}'`, "permanent");
  }
  return { commitSha, path };
}

/** Build a classified provider error from a non-OK Bitbucket response. */
async function bitbucketResponseError(
  response: Response,
  operation: string
): Promise<SourceControlProviderError> {
  // The status alone classifies the error, so an unreadable body must not mask it.
  const body = await response.text().catch(() => "");
  return SourceControlProviderError.fromFetchError(
    `Failed to ${operation}: ${response.status} ${body}`,
    new Error(body),
    response.status
  );
}

/** Parse a Bitbucket ISO-8601 timestamp into epoch ms; undefined when absent/invalid. */
function parseProviderTimestamp(value: string | null | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/**
 * Bitbucket Cloud implementation of SourceControlProvider.
 *
 * Uses one access token for app-level calls. The token needs the
 * `repository:write` and `pullrequest:write` scopes.
 * Every repository is confined to the configured workspace: any public
 * Bitbucket repository is readable, so a successful read alone does not mean
 * the repository belongs to this deployment.
 * Credential scopes are ignored: the deployment-wide token cannot be narrowed per call.
 */
export class BitbucketSourceControlProvider implements SourceControlProvider {
  readonly name = "bitbucket";

  private readonly accessToken: string;
  private readonly workspace: string;
  private readonly userAgent: string;
  private readonly branchesCache?: BitbucketProviderConfig["branchesCache"];

  constructor(config: BitbucketProviderConfig) {
    const accessToken = config.accessToken.trim();
    if (!accessToken) {
      throw new SourceControlProviderError("Bitbucket access token not configured.", "permanent");
    }
    const workspace = config.workspace.trim().toLowerCase();
    if (!workspace) {
      throw new SourceControlProviderError("Bitbucket workspace not configured.", "permanent");
    }
    this.accessToken = accessToken;
    this.workspace = workspace;
    this.userAgent = config.userAgent || USER_AGENT;
    this.branchesCache = config.branchesCache;
  }

  /**
   * Get repository information from the Bitbucket API.
   */
  async getRepository(
    auth: SourceControlAuthContext,
    config: GetRepositoryConfig
  ): Promise<RepositoryInfo> {
    const operation = "get repository";
    const response = await this.apiFetch(
      `${this.repositoryPath(config)}?fields=${REPOSITORY_FIELDS.join(",")}`,
      operation,
      { token: auth.token }
    );
    if (!response.ok) throw await bitbucketResponseError(response, operation);
    const data = await parseProviderResponse(
      response,
      bitbucketRepositorySchema,
      "Failed to get repository"
    );
    if (!data.mainbranch) {
      throw new SourceControlProviderError(
        "Failed to get repository: repository has no main branch",
        "permanent"
      );
    }

    return {
      ...data.full_name,
      defaultBranch: data.mainbranch.name,
      isPrivate: data.is_private,
      providerRepoId: data.uuid,
    };
  }

  /**
   * Refuse to create a pull request where one is already open. Bitbucket would accept
   * the request and overwrite the open one's title and description, whoever wrote them.
   */
  private async assertNoOpenPullRequest(
    token: string,
    { repository, sourceBranch, targetBranch }: CreatePullRequestConfig
  ): Promise<void> {
    const operation = "check for an open pull request";
    const query = new URLSearchParams({
      q: [
        'state="OPEN"',
        `source.repository.uuid=${JSON.stringify(bracedUuid(String(repository.providerRepoId)))}`,
        `source.branch.name=${JSON.stringify(sourceBranch)}`,
        `destination.branch.name=${JSON.stringify(targetBranch)}`,
      ].join(" AND "),
      pagelen: "1",
      fields: "values.id",
    });
    const response = await this.apiFetch(
      `${this.repositoryPath(repository)}/pullrequests?${query.toString()}`,
      operation,
      { token }
    );
    if (!response.ok) throw await bitbucketResponseError(response, operation);
    const data = await parseProviderResponse(
      response,
      pageSchema(bitbucketPullRequestIdentitySchema),
      `Failed to ${operation}`
    );
    const [existing] = data.values;
    if (existing) {
      throw new SourceControlProviderError(
        `Failed to create pull request: #${existing.id} is already open from '${sourceBranch}' to '${targetBranch}'`,
        "permanent",
        409
      );
    }
  }

  /**
   * Create a pull request on Bitbucket.
   */
  async createPullRequest(
    auth: SourceControlAuthContext,
    config: CreatePullRequestConfig
  ): Promise<CreatePullRequestResult> {
    if (config.reviewers && config.reviewers.length > 0) {
      // Bitbucket identifies reviewers by account UUID; resolving names would need
      // workspace member lookups. Log a warning so operators are aware.
      console.warn(
        "[bitbucket] reviewer assignment is not supported (name→UUID resolution not implemented); ignoring reviewers:",
        config.reviewers
      );
    }
    if (config.labels && config.labels.length > 0) {
      console.warn(
        "[bitbucket] pull requests do not support labels; ignoring labels:",
        config.labels
      );
    }

    await this.assertNoOpenPullRequest(auth.token, config);

    const operation = "create pull request";
    const response = await this.apiFetch(
      `${this.repositoryPath(config.repository)}/pullrequests`,
      operation,
      {
        token: auth.token,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          title: config.title,
          description: config.body,
          source: { branch: { name: config.sourceBranch } },
          destination: { branch: { name: config.targetBranch } },
          draft: config.draft ?? false,
        }),
      }
    );
    if (!response.ok) throw await bitbucketResponseError(response, operation);
    const data = await parseProviderResponse(
      response,
      bitbucketPullRequestSchema,
      "Failed to create pull request"
    );

    // headSha is omitted: this response abbreviates the head commit's hash.
    const status = deriveBitbucketPullRequestStatus(data);
    return {
      id: data.id,
      webUrl: data.links.html.href,
      apiUrl: data.links.self.href,
      lifecycleState: status.lifecycleState,
      isDraft: status.isDraft,
      sourceBranch: data.source.branch.name,
      targetBranch: data.destination.branch.name,
      repositoryExternalId: data.destination.repository?.uuid,
      providerUpdatedAt: parseProviderTimestamp(data.updated_on),
    };
  }

  /**
   * Read the current state of a pull request using the deployment access token.
   *
   * With a known repository UUID, tolerates renames: a stored owner outside the
   * workspace (a renamed workspace) is re-resolved by UUID before reading. A 404 (a
   * renamed repository) or another repository's pull request (one that has since
   * taken the old name) is re-resolved and retried once.
   */
  async getPullRequest(
    config: GetPullRequestConfig,
    _scope: CredentialScope
  ): Promise<PullRequestSnapshot> {
    const uuid = config.repositoryExternalId;
    let relocated =
      uuid && !this.isInWorkspace(config.owner)
        ? await this.resolveRepositoryLocationByUuid(uuid)
        : null;

    // Still refuses an owner outside the workspace when the UUID did not resolve into it.
    let data = await this.readPullRequest(relocated ?? config, config);
    if (data instanceof SourceControlProviderError && uuid && !relocated) {
      relocated = await this.resolveRepositoryLocationByUuid(uuid);
      if (relocated) data = await this.readPullRequest(relocated, config);
    }
    if (data instanceof SourceControlProviderError) throw data;

    const { owner, name } = relocated ?? config;
    const status = deriveBitbucketPullRequestStatus(data);
    // closed_on is also set while an open pull request waits in a merge queue.
    const closedAt =
      status.lifecycleState === "open" ? undefined : parseProviderTimestamp(data.closed_on);

    const headHash = data.source.commit?.hash;
    return {
      number: data.id,
      url: data.links.html.href,
      lifecycleState: status.lifecycleState,
      isDraft: status.isDraft,
      headBranch: data.source.branch.name,
      baseBranch: data.destination.branch.name,
      headSha: headHash && FULL_COMMIT_HASH.test(headHash) ? headHash : undefined,
      repoOwner: owner,
      repoName: name,
      repositoryExternalId: data.destination.repository?.uuid ?? config.repositoryExternalId,
      providerCreatedAt: parseProviderTimestamp(data.created_on),
      providerUpdatedAt: parseProviderTimestamp(data.updated_on),
      mergedAt: status.lifecycleState === "merged" ? closedAt : undefined,
      closedAt,
    };
  }

  /**
   * Read a pull request at a repository location. Returns the error, for the caller to
   * recover from or throw, when the expected repository's pull request is not there.
   */
  private async readPullRequest(
    { owner, name }: GetRepositoryConfig,
    { number, repositoryExternalId }: Pick<GetPullRequestConfig, "number" | "repositoryExternalId">
  ): Promise<BitbucketPullRequest | SourceControlProviderError> {
    const operation = "get pull request";
    // Bitbucket only includes closed_on on reads that ask for it. It abbreviates the
    // head commit's hash unless the read asks for a field the short form lacks.
    const response = await this.apiFetch(
      `${this.repositoryPath({ owner, name })}/pullrequests/${number}?fields=%2Bclosed_on,%2Bsource.commit.date`,
      operation
    );
    if (response.status === 404) return await bitbucketResponseError(response, operation);
    if (!response.ok) throw await bitbucketResponseError(response, operation);
    const data = await parseProviderResponse(
      response,
      bitbucketPullRequestSchema,
      `Failed to ${operation}`
    );

    const actualUuid = data.destination.repository?.uuid;
    if (
      repositoryExternalId &&
      actualUuid &&
      normalizeUuid(actualUuid) !== normalizeUuid(repositoryExternalId)
    ) {
      return new SourceControlProviderError(
        `Failed to ${operation}: '${owner}/${name}' is now a different repository`,
        "permanent",
        404
      );
    }
    return data;
  }

  /**
   * Resolve a repository's current location from its stable UUID, which Bitbucket
   * accepts in place of the slug; null when the workspace has no such repository.
   */
  private async resolveRepositoryLocationByUuid(
    uuid: string
  ): Promise<{ owner: string; name: string } | null> {
    const operation = "resolve repository by UUID";
    const response = await this.apiFetch(
      `${this.repositoryPath({ owner: this.workspace, name: bracedUuid(uuid) })}?fields=${REPOSITORY_FIELDS.join(",")}`,
      operation
    );
    if (response.status === 404) return null;
    if (!response.ok) throw await bitbucketResponseError(response, operation);

    try {
      const data = await parseProviderResponse(
        response,
        bitbucketRepositorySchema,
        `Failed to ${operation}`
      );
      return data.full_name;
    } catch (error) {
      // A malformed resolution body degrades to "not resolved" so the caller
      // surfaces the original failure instead.
      if (error instanceof SourceControlProviderError && error.errorType === "permanent") {
        return null;
      }
      throw error;
    }
  }

  /**
   * UUIDs of the workspace's repositories the access token has explicit write
   * access to, optionally narrowed to one repository.
   */
  private async fetchWritableRepositoryUuids(uuid?: string): Promise<Set<string>> {
    const query = new URLSearchParams({
      role: "contributor",
      pagelen: String(PAGE_LENGTH),
      fields: "next,values.uuid",
      ...(uuid ? { q: `uuid=${JSON.stringify(uuid)}` } : {}),
    });
    const repositories = await this.fetchAllPages(
      `/repositories/${encodeSegment(this.workspace)}?${query.toString()}`,
      bitbucketRepositoryIdentitySchema,
      "check repository permissions"
    );
    return new Set(repositories.map((repository) => repository.uuid));
  }

  /**
   * Check whether a specific repository is accessible using the deployment access token.
   *
   * Reading a private repository proves the token was granted it. Anyone can read
   * a public one, so that also needs explicit write access.
   */
  async checkRepositoryAccess(config: GetRepositoryConfig): Promise<RepositoryAccessResult | null> {
    if (!this.isInWorkspace(config.owner)) return null;

    const operation = "check repository access";
    const response = await this.apiFetch(
      `${this.repositoryPath(config)}?fields=${REPOSITORY_FIELDS.join(",")}`,
      operation
    );
    // Bitbucket documents 403 for a private repository the token was not granted, but
    // answers 404 (checked with a repository access token, 2026-12-25). It answers 403
    // when the token lacks a scope, which must surface as an error.
    if (response.status === 404) return null;
    if (!response.ok) throw await bitbucketResponseError(response, operation);
    const data = await parseProviderResponse(
      response,
      bitbucketRepositorySchema,
      "Failed to check repository access"
    );
    if (!data.mainbranch) return null;
    if (!data.is_private && !(await this.fetchWritableRepositoryUuids(data.uuid)).has(data.uuid)) {
      return null;
    }

    const { owner, name } = data.full_name;
    return {
      repoId: await deriveBitbucketRepositoryId(data.uuid),
      repoOwner: owner.toLowerCase(),
      repoName: name.toLowerCase(),
      defaultBranch: data.mainbranch.name,
    };
  }

  /**
   * List every repository in the configured workspace that the access token was
   * granted, by the same rule as checkRepositoryAccess.
   */
  async listRepositories(): Promise<InstallationRepository[]> {
    const fields = ["next", ...REPOSITORY_FIELDS.map((field) => `values.${field}`)].join(",");
    const repositories = await this.fetchAllPages(
      `/repositories/${encodeSegment(this.workspace)}?pagelen=${PAGE_LENGTH}&fields=${fields}`,
      bitbucketRepositorySchema,
      "list repositories"
    );
    const writableUuids = repositories.some((repository) => !repository.is_private)
      ? await this.fetchWritableRepositoryUuids()
      : new Set<string>();

    return await Promise.all(
      repositories
        .filter(
          (
            repository
          ): repository is BitbucketRepository & {
            mainbranch: NonNullable<BitbucketRepository["mainbranch"]>;
          } =>
            Boolean(repository.mainbranch) &&
            (repository.is_private || writableUuids.has(repository.uuid))
        )
        .map(async (repository) => ({
          id: await deriveBitbucketRepositoryId(repository.uuid),
          ...repository.full_name,
          description: repository.description ?? null,
          private: repository.is_private,
          // Bitbucket Cloud's API does not document an archived state.
          archived: false,
          defaultBranch: repository.mainbranch.name,
        }))
    );
  }

  /**
   * List branches for a repository.
   */
  listBranches(
    config: GetRepositoryConfig,
    context: ListBranchesContext
  ): Promise<ListBranchesResult> {
    return listBranchesWithCache(
      config,
      () => this.fetchBranches(config),
      context,
      this.branchesCache
    );
  }

  private async fetchBranches(config: GetRepositoryConfig): Promise<{ name: string }[]> {
    return await this.fetchAllPages(
      `${this.repositoryPath(config)}/refs/branches?pagelen=${PAGE_LENGTH}&fields=next,values.name`,
      bitbucketBranchSchema,
      "list branches"
    );
  }

  async createCommitStatus(): Promise<void> {
    // Automation commit statuses come from GitHub Event triggers only.
    throw new SourceControlProviderError(
      "Commit statuses are not supported for Bitbucket",
      "permanent"
    );
  }

  async getBranchHead(
    config: GetRepositoryConfig & { branch: string },
    _scope: CredentialScope
  ): Promise<string | null> {
    const operation = "resolve branch head";
    const response = await this.apiFetch(
      `${this.repositoryPath(config)}/refs/branches/${encodeSegment(config.branch)}?fields=target.hash`,
      operation
    );
    if (response.status === 404) return null;
    if (!response.ok) throw await bitbucketResponseError(response, operation);
    const data = await parseProviderResponse(
      response,
      bitbucketBranchHeadSchema,
      "Failed to resolve branch head"
    );
    return data.target.hash;
  }

  /**
   * Resolve a branch, tag, or commit to the newest commit in its history.
   *
   * The single-commit endpoint does not accept ref names containing a slash;
   * the history endpoint takes any ref name or commit hash.
   */
  async resolveCommit(
    config: GetRepositoryConfig & { ref: string },
    _scope: CredentialScope
  ): Promise<ResolvedCommit | null> {
    const operation = "resolve commit";
    const response = await this.apiFetch(
      `${this.repositoryPath(config)}/commits/${encodeSegment(config.ref)}?pagelen=1&fields=values.hash`,
      operation
    );
    if (response.status === 404) return null;
    if (!response.ok) throw await bitbucketResponseError(response, operation);
    const data = await parseProviderResponse(
      response,
      pageSchema(bitbucketCommitSchema),
      "Failed to resolve commit"
    );
    const [commit] = data.values;
    return commit ? { sha: commit.hash } : null;
  }

  /**
   * Whether a path is a directory at a commit; false when it is missing or a file.
   * The listing endpoint cannot tell: for a file it returns the file's contents.
   */
  private async isSourceDirectory(
    repository: GetRepositoryConfig & { commitSha: string },
    path: string,
    operation: string
  ): Promise<boolean> {
    const response = await this.apiFetch(
      `${this.repositoryPath(repository)}/src/${encodeSegment(repository.commitSha)}/${encodeSourcePath(path)}?format=meta&fields=type`,
      operation
    );
    if (response.status === 404) return false;
    if (!response.ok) throw await bitbucketResponseError(response, operation);
    const data = await parseProviderResponse(
      response,
      bitbucketSourceMetadataSchema,
      "Failed to list repository tree"
    );
    return data.type === "commit_directory";
  }

  async listTree(
    config: GetRepositoryConfig & { commitSha: string; path?: string | null },
    _scope: CredentialScope
  ): Promise<RepositoryTree> {
    const operation = "list repository tree";
    const scopedPath = config.path?.trim() || null;
    if (scopedPath && !(await this.isSourceDirectory(config, scopedPath, operation))) {
      return { entries: [], truncated: false };
    }
    const scopedDepth = scopedPath ? scopedPath.split("/").length : 0;
    const directory = scopedPath ? `${encodeSourcePath(scopedPath)}/` : "";
    const query = new URLSearchParams({
      max_depth: String(MAX_TREE_DEPTH),
      pagelen: String(PAGE_LENGTH),
      fields: "next,values.path,values.type,values.attributes,values.size",
    });
    const entries: RepositoryTreeEntry[] = [];
    let depthExceeded = false;
    let next: string | undefined =
      `${this.repositoryPath(config)}/src/${encodeSegment(config.commitSha)}/${directory}?${query.toString()}`;

    for (let page = 1; next !== undefined && page <= MAX_TREE_PAGES; page++) {
      const response = await this.apiFetch(next, operation);
      if (response.status === LISTING_TIMEOUT_STATUS) return { entries, truncated: true };
      if (!response.ok) throw await bitbucketResponseError(response, operation);
      const data = await parseProviderResponse(
        response,
        pageSchema(bitbucketSourceEntrySchema),
        "Failed to list repository tree"
      );
      for (const entry of data.values) {
        const attributes = entry.attributes ?? [];
        const type = classifySourceEntry(entry.type, attributes);
        // A directory at the depth limit is listed without its contents.
        if (type === "directory" && entry.path.split("/").length - scopedDepth >= MAX_TREE_DEPTH) {
          depthExceeded = true;
        }
        entries.push({
          path: entry.path,
          type,
          blobId: buildBlobId(config.commitSha, entry.path),
          sizeBytes: entry.size ?? null,
          executable: attributes.includes("executable"),
        });
      }
      next = this.nextPagePath(data.next, operation);
    }
    return { entries, truncated: depthExceeded || next !== undefined };
  }

  async readBlob(
    config: GetRepositoryConfig & { blobId: string; maxBytes: number },
    _scope: CredentialScope
  ): Promise<Uint8Array> {
    const operation = "read blob";
    const { commitSha, path } = parseBlobId(config.blobId);
    const response = await this.apiFetch(
      `${this.repositoryPath(config)}/src/${encodeSegment(commitSha)}/${encodeSourcePath(path)}`,
      operation
    );
    // Bitbucket redirects Git LFS files to a separate media host.
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new SourceControlProviderError(
        `Failed to read blob: ${path} is stored in Git LFS, which is not supported`,
        "permanent"
      );
    }
    if (!response.ok) throw await bitbucketResponseError(response, operation);
    try {
      return await readResponseBytesWithinLimit(response, config.maxBytes, config.blobId);
    } catch (error) {
      if (error instanceof SourceControlProviderError) throw error;
      throw responseBodyError(`Failed to ${operation}`, error);
    }
  }

  /**
   * Generate authentication for git push operations using the deployment access token.
   */
  async generatePushAuth(_scope: CredentialScope): Promise<GitPushAuthContext> {
    return {
      authType: "token",
      token: this.accessToken,
    };
  }

  async generateCredentialHelperAuth(_scope: CredentialScope): Promise<CredentialHelperAuth> {
    return {
      username: BITBUCKET_GIT_USERNAME,
      password: this.accessToken,
      expiresAtEpochMs: Date.now() + BITBUCKET_CREDENTIAL_HELPER_TTL_MS,
    };
  }

  buildManualPullRequestUrl(config: BuildManualPullRequestUrlConfig): string {
    const query = new URLSearchParams({ source: config.sourceBranch, dest: config.targetBranch });
    return (
      `https://bitbucket.org/${encodeSegment(config.owner)}/${encodeSegment(config.name)}` +
      `/pull-requests/new?${query.toString()}`
    );
  }

  buildGitPushSpec(config: BuildGitPushSpecConfig): GitPushSpec {
    // Workspace and repository slugs are always URL-safe, so no percent-encoding:
    // git clients expect literal path segments in remote URLs.
    const repositoryUrl = `bitbucket.org/${config.owner}/${config.name}.git`;
    return {
      remoteUrl: `https://${BITBUCKET_GIT_USERNAME}:${config.auth.token}@${repositoryUrl}`,
      redactedRemoteUrl: `https://${BITBUCKET_GIT_USERNAME}:<redacted>@${repositoryUrl}`,
      refspec: `${config.sourceRef}:refs/heads/${config.targetBranch}`,
      targetBranch: config.targetBranch,
      repoOwner: config.owner,
      repoName: config.name,
      force: config.force ?? false,
    };
  }

  private isInWorkspace(owner: string): boolean {
    return owner.toLowerCase() === this.workspace;
  }

  /** API path of a repository, refusing any outside the configured workspace. */
  private repositoryPath({ owner, name }: GetRepositoryConfig): string {
    if (!this.isInWorkspace(owner)) {
      throw new SourceControlProviderError(
        `Repository '${owner}/${name}' is outside the configured Bitbucket workspace`,
        "permanent",
        403
      );
    }
    return `/repositories/${encodeSegment(owner)}/${encodeSegment(name)}`;
  }

  /** Follow a paginated collection to its end. */
  private async fetchAllPages<Item extends z.ZodType>(
    path: string,
    item: Item,
    operation: string
  ): Promise<z.output<Item>[]> {
    const schema = pageSchema(item);
    const items: z.output<Item>[] = [];
    let next: string | undefined = path;
    while (next !== undefined) {
      const response = await this.apiFetch(next, operation);
      if (!response.ok) throw await bitbucketResponseError(response, operation);
      const data: z.output<typeof schema> = await parseProviderResponse(
        response,
        schema,
        `Failed to ${operation}`
      );
      items.push(...data.values);
      next = this.nextPagePath(data.next, operation);
    }
    return items;
  }

  /**
   * Reduce an opaque `next` link to an API path. The access token travels with
   * every request, so a link to anywhere but the API is refused.
   */
  private nextPagePath(next: string | undefined, operation: string): string | undefined {
    if (next === undefined) return undefined;
    if (!next.startsWith(`${BITBUCKET_API_BASE}/`)) {
      throw new SourceControlProviderError(
        `Failed to ${operation}: unexpected pagination link`,
        "permanent"
      );
    }
    return next.slice(BITBUCKET_API_BASE.length);
  }

  /**
   * Bitbucket API request with transport failures classified. Uses the
   * deployment access token unless a caller token is given.
   *
   * Redirects are returned, not followed: at this Worker's compatibility date,
   * fetch would send the token on to another host.
   */
  private async apiFetch(
    path: string,
    operation: string,
    {
      token = this.accessToken,
      headers,
      ...init
    }: Omit<RequestInit, "redirect"> & { token?: string } = {}
  ): Promise<Response> {
    try {
      return await fetch(`${BITBUCKET_API_BASE}${path}`, {
        ...init,
        redirect: "manual",
        // Not cleared once headers arrive, so it also bounds reading the body.
        signal: AbortSignal.timeout(BITBUCKET_FETCH_TIMEOUT_MS),
        headers: {
          Authorization: `Bearer ${token}`,
          "User-Agent": this.userAgent,
          ...(headers as Record<string, string> | undefined),
        },
      });
    } catch (error) {
      throw SourceControlProviderError.fromFetchError(
        `Failed to ${operation}: ${error instanceof Error ? error.message : String(error)}`,
        error
      );
    }
  }
}

/**
 * Create a Bitbucket Cloud source control provider.
 */
export function createBitbucketProvider(config: BitbucketProviderConfig): SourceControlProvider {
  return new BitbucketSourceControlProvider(config);
}
