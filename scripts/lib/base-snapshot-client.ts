import { BaseSnapshotInUseError, managedNamePattern } from "./base-snapshot-retention.ts";
import type {
  BaseSnapshot,
  BaseSnapshotClient,
  BaseSnapshotReference,
  BaseSnapshotScope,
} from "./base-snapshot-retention.ts";
import {
  DaytonaApiError,
  DaytonaNotFoundError,
  DaytonaRestClient,
  resolveDaytonaApiUrl,
} from "../../packages/control-plane/src/sandbox/daytona-rest-client";
import {
  VercelSandboxApiError,
  VercelSandboxClient,
} from "../../packages/control-plane/src/sandbox/providers/vercel/client";

function timestamp(value: string | null | undefined): number {
  return value == null ? NaN : Date.parse(value);
}

export class VercelBaseSnapshotClient implements BaseSnapshotClient {
  constructor(
    private readonly client: Pick<
      VercelSandboxClient,
      "listNamedSandboxes" | "listAllSnapshots" | "deleteSnapshot"
    >,
    private readonly scope: BaseSnapshotScope
  ) {}

  async list(): Promise<BaseSnapshot[]> {
    const inventory: BaseSnapshot[] = [];
    const pattern = managedNamePattern(this.scope);
    for (const sandbox of await this.client.listNamedSandboxes({
      namePrefix: `${this.scope.prefix}-`,
    })) {
      if (!pattern.test(sandbox.name)) continue;
      for (const snapshot of await this.client.listAllSnapshots({ name: sandbox.name })) {
        inventory.push({
          id: snapshot.id,
          name: sandbox.name,
          createdAtMs: snapshot.createdAt,
          lastUsedAtMs: snapshot.lastUsedAt,
          ready: snapshot.status === "created",
          terminal: snapshot.status === "created" || snapshot.status === "failed",
        });
      }
    }
    return inventory;
  }

  async delete(snapshot: BaseSnapshotReference): Promise<void> {
    try {
      await this.client.deleteSnapshot(snapshot.id);
    } catch (error) {
      if (!(error instanceof VercelSandboxApiError && error.status === 404)) throw error;
    }
  }
}

/** A Daytona base snapshot is an image. */
export class DaytonaBaseSnapshotClient implements BaseSnapshotClient {
  constructor(
    private readonly client: Pick<DaytonaRestClient, "searchImages" | "deleteImage">,
    private readonly scope: BaseSnapshotScope
  ) {}

  async list(): Promise<BaseSnapshot[]> {
    const images = await this.client.searchImages({ name_prefix: `${this.scope.prefix}-` });
    return images.map((image) => ({
      id: image.id,
      name: image.name ?? "",
      createdAtMs: timestamp(image.created_at),
      ready: image.status === "ready",
      terminal: image.status === "ready" || image.status === "failed",
    }));
  }

  async delete(snapshot: BaseSnapshotReference): Promise<void> {
    try {
      await this.client.deleteImage(snapshot.id);
    } catch (error) {
      if (error instanceof DaytonaNotFoundError) return;
      if (error instanceof DaytonaApiError && error.status === 409) {
        throw new BaseSnapshotInUseError(error);
      }
      throw error;
    }
  }
}

function required(env: NodeJS.ProcessEnv, key: string): string {
  if (!env[key]) throw new Error(`${key} is required`);
  return env[key];
}

// Operator guard only; each canonical client owns its default and URL normalization.
function providerUrl(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const parsed = new URL(value);
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))
  ) {
    throw new Error("Provider URL must use HTTPS (HTTP is allowed only on loopback)");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash)
    throw new Error("Invalid provider URL");
  return value;
}

export function createSnapshotClient(
  policy: BaseSnapshotScope,
  env: NodeJS.ProcessEnv
): BaseSnapshotClient {
  switch (policy.provider) {
    case "vercel":
      return new VercelBaseSnapshotClient(
        new VercelSandboxClient(
          {
            token: required(env, "VERCEL_TOKEN"),
            projectId: required(env, "VERCEL_PROJECT_ID"),
            teamId: env.VERCEL_TEAM_ID,
            apiBaseUrl: providerUrl(env.VERCEL_SANDBOX_API_BASE_URL),
          },
          { info: (message, data) => console.error(JSON.stringify({ message, ...data })) }
        ),
        policy
      );
    case "daytona":
      return new DaytonaBaseSnapshotClient(
        new DaytonaRestClient({
          apiKey: required(env, "DAYTONA_API_KEY"),
          apiUrl: resolveDaytonaApiUrl(env.DAYTONA_API_URL),
        }),
        policy
      );
  }
}
