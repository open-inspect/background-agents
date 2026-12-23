import { GITHUB_COMMAND_EVENT_TYPE, getGitHubCommand } from "@open-inspect/shared/triggers";
import { parseAutomationTriggerFields, type AutomationRow } from "../db/automation-store";

type CommandAutomation = Pick<AutomationRow, "trigger_type" | "trigger_config" | "event_type">;

/**
 * Where a repository's enabled automations for an event are read from: the lookup by repository
 * id that GitHub event admission uses, so a renamed repository keeps its commands.
 */
export interface CommandAutomationSource {
  getGitHubAutomationsForEvent(
    repositoryId: number,
    eventType: string
  ): Promise<Array<{ automation: CommandAutomation }>>;
}

/** The commands of a repository's enabled GitHub command automations, such as `/custom-review`. */
export async function listAutomationCommands(
  source: CommandAutomationSource,
  repositoryExternalId: string
): Promise<string[]> {
  const repositoryId = Number(repositoryExternalId);
  if (!Number.isSafeInteger(repositoryId)) return [];
  const matches = await source.getGitHubAutomationsForEvent(
    repositoryId,
    GITHUB_COMMAND_EVENT_TYPE
  );
  return matches
    .map(({ automation }) => commandOf(automation))
    .filter((command) => command !== null);
}

function commandOf(automation: CommandAutomation): string | null {
  try {
    const conditions = parseAutomationTriggerFields(automation).triggerConfig?.conditions ?? [];
    return getGitHubCommand(automation.event_type, conditions);
  } catch {
    return null;
  }
}

/** Blank lines, ending at any terminator a multiline regex starts a line after. */
const LEADING_BLANK_LINES = /^(?:[^\S\n\r\u2028\u2029]*[\n\r\u2028\u2029])+/;

/**
 * Whether a comment opens with one of `commands`: at the start of its first line that is not
 * blank, ending at a word break, as the automation's own condition requires of a line. Such a
 * comment is addressed to the automation and is not feedback.
 */
export function opensWithCommand(body: string, commands: readonly string[]): boolean {
  const text = body.replace(LEADING_BLANK_LINES, "");
  return commands.some(
    (command) => text.startsWith(command) && !/\S/.test(text.charAt(command.length))
  );
}
