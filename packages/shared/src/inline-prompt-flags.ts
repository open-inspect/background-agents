/**
 * Parser for the `!model` and `!reasoning` flags users can put at the start of
 * a bot request (a Slack message or a GitHub `@mention` comment). Parsing is
 * shared so every integration accepts the same grammar; each integration
 * decides how the parsed values are validated and applied.
 */

export interface InlinePromptOptions {
  model?: string;
  reasoningEffort?: string;
}

export const EMPTY_INLINE_PROMPT_OPTIONS: InlinePromptOptions = {};

export type ParseInlinePromptFlagsResult =
  { ok: true; text: string; options: InlinePromptOptions } | { ok: false; error: string };

// A flag name, then ":" or whitespace (or nothing at all), then its value.
const FLAG_PATTERN = /^!(model|reasoning)(?::|\s+|$)(\S*)/;

/** Parse a contiguous prefix of model and reasoning flags. */
export function parseInlinePromptFlags(text: string): ParseInlinePromptFlagsResult {
  let remaining = text.trimStart();
  const options: InlinePromptOptions = {};

  let match: RegExpExecArray | null;
  while ((match = FLAG_PATTERN.exec(remaining))) {
    const [flag, name, value] = match;
    if (!value || value.startsWith("!")) {
      return { ok: false, error: `The !${name} flag requires a value.` };
    }

    const field = name === "model" ? "model" : "reasoningEffort";
    if (options[field]) {
      return { ok: false, error: `The !${name} flag can only be specified once.` };
    }
    options[field] = value;
    remaining = remaining.slice(flag.length).trimStart();
  }

  return { ok: true, text: remaining.trim(), options };
}

export function hasInlinePromptOptions(options: InlinePromptOptions): boolean {
  return options.model !== undefined || options.reasoningEffort !== undefined;
}
