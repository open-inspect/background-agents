import { z } from "zod";
import { repositoryPairInputSchema } from "./repositories";

/**
 * Custom agents: named, reusable session presets. An agent carries instructions that reach the
 * agent's system context, skills installed in every session it runs, the repositories it may work
 * in, and an optional model. People pick an agent when they start a session.
 */

export const MAX_AGENT_NAME_LENGTH = 80;
export const MAX_AGENT_DESCRIPTION_LENGTH = 300;
/**
 * Agent instructions share the boot context with pinned memory, whose rendered budget shrinks by
 * the instructions' length, so this ceiling bounds how much memory an agent can displace.
 */
export const MAX_AGENT_INSTRUCTIONS_CHARS = 20_000;
export const MAX_AGENT_SKILLS = 50;
export const MAX_AGENT_REPOSITORIES = 50;

const agentRepositoriesInputSchema = z
  .array(repositoryPairInputSchema)
  .max(MAX_AGENT_REPOSITORIES, {
    message: `repositories must contain at most ${MAX_AGENT_REPOSITORIES} entries`,
  })
  .transform((repositories) => {
    const seen = new Set<string>();
    return repositories.filter((repository) => {
      const key = `${repository.repoOwner}/${repository.repoName}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  });

const agentSkillIdsInputSchema = z
  .array(z.string().trim().min(1))
  .max(MAX_AGENT_SKILLS, { message: `skillIds must contain at most ${MAX_AGENT_SKILLS} entries` })
  .transform((ids) => [...new Set(ids)]);

/** Fields an agent is created or replaced with. */
export const agentInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(MAX_AGENT_NAME_LENGTH),
  description: z.string().trim().max(MAX_AGENT_DESCRIPTION_LENGTH).optional().default(""),
  instructions: z.string().max(MAX_AGENT_INSTRUCTIONS_CHARS).optional().default(""),
  skillIds: agentSkillIdsInputSchema.optional().default([]),
  /** Repositories sessions with this agent may target. Empty allows any. */
  repositories: agentRepositoriesInputSchema.optional().default([]),
  /** Null uses the model of whoever starts the session. */
  model: z.string().trim().min(1).nullish().default(null),
  reasoningEffort: z.string().trim().min(1).nullish().default(null),
});

export type AgentInput = z.input<typeof agentInputSchema>;
export type ParsedAgentInput = z.output<typeof agentInputSchema>;

export const agentRepositorySchema = z.strictObject({
  repoOwner: z.string(),
  repoName: z.string(),
});

export const agentSchema = z.strictObject({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  instructions: z.string(),
  skillIds: z.array(z.string()),
  repositories: z.array(agentRepositorySchema),
  model: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
  createdBy: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const listAgentsResponseSchema = z.strictObject({ agents: z.array(agentSchema) });
export const agentDetailResponseSchema = z.strictObject({ agent: agentSchema });

/** The agent a session was started with, as pinned at creation. */
export const sessionAgentSchema = z.strictObject({
  agentId: z.string(),
  name: z.string(),
});

export type Agent = z.infer<typeof agentSchema>;
export type AgentRepository = z.infer<typeof agentRepositorySchema>;
export type ListAgentsResponse = z.infer<typeof listAgentsResponseSchema>;
export type AgentDetailResponse = z.infer<typeof agentDetailResponseSchema>;
export type SessionAgent = z.infer<typeof sessionAgentSchema>;

/** Whether an agent allows a session to target every repository in the list. */
export function agentAllowsRepositories(
  agent: Pick<Agent, "repositories">,
  repositories: readonly { repoOwner: string; repoName: string }[]
): boolean {
  if (agent.repositories.length === 0) return true;
  const allowed = new Set(
    agent.repositories.map(
      (repository) => `${repository.repoOwner.toLowerCase()}/${repository.repoName.toLowerCase()}`
    )
  );
  return repositories.every((repository) =>
    allowed.has(`${repository.repoOwner.toLowerCase()}/${repository.repoName.toLowerCase()}`)
  );
}
