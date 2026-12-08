-- Custom agents: named session presets with instructions, skills, an allowed repository list
-- and an optional model. Skill ids and repositories are JSON arrays; a deleted or disabled skill
-- is skipped when a session resolves its skills.
CREATE TABLE agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  skill_ids TEXT NOT NULL DEFAULT '[]',
  repositories TEXT NOT NULL DEFAULT '[]',
  model TEXT,
  reasoning_effort TEXT,
  created_by TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX agents_name_unique ON agents (lower(name));

-- The agent a session started with, pinned at creation: later edits or deletion of the agent
-- never change a running session's instructions.
CREATE TABLE session_agents (
  session_id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  agent_name TEXT NOT NULL,
  instructions TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX session_agents_agent_id ON session_agents (agent_id);
