"use client";

import type { Agent } from "@open-inspect/shared/types/agents";
import { Combobox, type ComboboxOption } from "@/components/ui/combobox";
import { AgentsIcon } from "@/components/ui/icons";

const NO_AGENT = "__none__";

interface SessionAgentSelectorProps {
  agents: readonly Agent[];
  value: string | null;
  onChange: (agent: Agent | null) => void;
  disabled?: boolean;
}

/** Composer control for the custom agent a new session starts with. */
export function SessionAgentSelector({
  agents,
  value,
  onChange,
  disabled,
}: SessionAgentSelectorProps) {
  const selected = agents.find((agent) => agent.id === value) ?? null;
  const options: ComboboxOption[] = [
    { value: NO_AGENT, label: "No agent", description: "Start a regular session" },
    ...agents.map((agent) => ({
      value: agent.id,
      label: agent.name,
      description: agent.description || undefined,
    })),
  ];

  return (
    <Combobox
      value={selected?.id ?? NO_AGENT}
      onChange={(next) => onChange(agents.find((agent) => agent.id === next) ?? null)}
      items={options}
      searchable={agents.length > 6}
      searchPlaceholder="Search agents"
      direction="up"
      dropdownWidth="w-64"
      disabled={disabled}
      triggerClassName="flex max-w-full items-center gap-1 text-sm text-muted-foreground hover:text-foreground disabled:opacity-50 disabled:cursor-not-allowed transition"
    >
      <AgentsIcon className="h-3.5 w-3.5" />
      <span className="max-w-36 truncate" aria-label="Agent">
        {selected ? selected.name : "no agent"}
      </span>
    </Combobox>
  );
}
