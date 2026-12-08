import type { Agent, AgentRepository, ParsedAgentInput } from "@open-inspect/shared/types/agents";
import { generateId } from "../auth/crypto";
import type { Pinned } from "../session/pinned";
import { isUniqueConstraintError } from "./errors";
import { parseJsonStringArray } from "./json-columns";
import type { SqlDatabase, SqlStatement } from "./sql-database";

interface AgentRow {
  id: string;
  name: string;
  description: string;
  instructions: string;
  skill_ids: string;
  repositories: string;
  model: string | null;
  reasoning_effort: string | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

interface SessionAgentRow {
  agent_id: string;
  agent_name: string;
  instructions: string;
}

/** Another agent already uses the name, compared case-insensitively. */
export class AgentNameConflictError extends Error {
  constructor() {
    super("An agent with this name already exists");
  }
}

/** The agent a session starts with, as pinned into the creation batch. */
export interface SessionAgentPin {
  agentId: string;
  name: string;
  instructions: string;
}

function parseRepositories(value: string): AgentRepository[] {
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) =>
      entry &&
      typeof entry === "object" &&
      typeof (entry as AgentRepository).repoOwner === "string" &&
      typeof (entry as AgentRepository).repoName === "string"
        ? [
            {
              repoOwner: (entry as AgentRepository).repoOwner,
              repoName: (entry as AgentRepository).repoName,
            },
          ]
        : []
    );
  } catch {
    return [];
  }
}

function toAgent(row: AgentRow): Agent {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    skillIds: parseJsonStringArray(row.skill_ids) ?? [],
    repositories: parseRepositories(row.repositories),
    model: row.model,
    reasoningEffort: row.reasoning_effort,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function repositoriesColumn(input: ParsedAgentInput): string {
  return JSON.stringify(
    input.repositories.map(({ repoOwner, repoName }) => ({ repoOwner, repoName }))
  );
}

/** Workspace-wide custom agents. */
export class AgentStore {
  constructor(private readonly db: SqlDatabase) {}

  async list(): Promise<Agent[]> {
    const rows = await this.db
      .prepare("SELECT * FROM agents ORDER BY lower(name), id")
      .all<AgentRow>();
    return (rows.results ?? []).map(toAgent);
  }

  async get(id: string): Promise<Agent | null> {
    const row = await this.db
      .prepare("SELECT * FROM agents WHERE id = ?")
      .bind(id)
      .first<AgentRow>();
    return row ? toAgent(row) : null;
  }

  async create(input: ParsedAgentInput, userId: string): Promise<Agent> {
    const now = Date.now();
    const id = generateId();
    try {
      await this.db
        .prepare(
          `INSERT INTO agents
             (id, name, description, instructions, skill_ids, repositories, model,
              reasoning_effort, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          id,
          input.name,
          input.description,
          input.instructions,
          JSON.stringify(input.skillIds),
          repositoriesColumn(input),
          input.model ?? null,
          input.reasoningEffort ?? null,
          userId,
          now,
          now
        )
        .run();
    } catch (e) {
      if (isUniqueConstraintError(e)) throw new AgentNameConflictError();
      throw e;
    }
    const agent = await this.get(id);
    if (!agent) throw new Error(`Agent ${id} was not readable after insert`);
    return agent;
  }

  /** Replace an agent's fields. Returns null when the agent does not exist. */
  async update(id: string, input: ParsedAgentInput): Promise<Agent | null> {
    let changes: number;
    try {
      const result = await this.db
        .prepare(
          `UPDATE agents SET name = ?, description = ?, instructions = ?, skill_ids = ?,
             repositories = ?, model = ?, reasoning_effort = ?, updated_at = ?
           WHERE id = ?`
        )
        .bind(
          input.name,
          input.description,
          input.instructions,
          JSON.stringify(input.skillIds),
          repositoriesColumn(input),
          input.model ?? null,
          input.reasoningEffort ?? null,
          Date.now(),
          id
        )
        .run();
      changes = result.meta?.changes ?? 0;
    } catch (e) {
      if (isUniqueConstraintError(e)) throw new AgentNameConflictError();
      throw e;
    }
    return changes > 0 ? this.get(id) : null;
  }

  /** Delete an agent. Sessions keep the instructions they were pinned with. */
  async delete(id: string): Promise<boolean> {
    const result = await this.db.prepare("DELETE FROM agents WHERE id = ?").bind(id).run();
    return (result.meta?.changes ?? 0) > 0;
  }
}

/** The agent pinned to each session at creation. */
export class SessionAgentStore {
  constructor(private readonly db: SqlDatabase) {}

  /**
   * Statements that pin a session's agent inside the session-creation batch, so the pin commits
   * with the session row. An inherited pin copies the parent's, and copies nothing when the
   * parent has none.
   */
  bindPinned(sessionId: string, pin: Pinned<SessionAgentPin>, createdAt: number): SqlStatement[] {
    if (pin.kind === "inherited") {
      return [
        this.db
          .prepare(
            `INSERT INTO session_agents (session_id, agent_id, agent_name, instructions, created_at)
             SELECT ?, agent_id, agent_name, instructions, ? FROM session_agents
             WHERE session_id = ?`
          )
          .bind(sessionId, createdAt, pin.parentSessionId),
      ];
    }
    return [
      this.db
        .prepare(
          `INSERT INTO session_agents (session_id, agent_id, agent_name, instructions, created_at)
           VALUES (?, ?, ?, ?, ?)`
        )
        .bind(sessionId, pin.value.agentId, pin.value.name, pin.value.instructions, createdAt),
    ];
  }

  async get(sessionId: string): Promise<SessionAgentPin | null> {
    const row = await this.db
      .prepare("SELECT agent_id, agent_name, instructions FROM session_agents WHERE session_id = ?")
      .bind(sessionId)
      .first<SessionAgentRow>();
    return row
      ? { agentId: row.agent_id, name: row.agent_name, instructions: row.instructions }
      : null;
  }
}
