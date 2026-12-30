// @vitest-environment jsdom
/// <reference types="@testing-library/jest-dom" />

import { useState } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import * as matchers from "@testing-library/jest-dom/matchers";
import type { ModelCategory } from "@open-inspect/shared/models";
import {
  listAuthConnections,
  type AgentConfigContext,
  type AgentSelection,
} from "@/lib/auth-connections";
import { AgentConfigFields, type AgentConfigChange } from "./agent-config-fields";

expect.extend(matchers);

beforeAll(() => {
  // Radix Select uses pointer capture and scrollIntoView, which jsdom lacks.
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(cleanup);

const SONNET = "anthropic/claude-sonnet-4-6";
const GPT = "openai/gpt-5.6-sol";
const ACCOUNT_ID = "a".repeat(32);

const OPTIONS: ModelCategory[] = [
  { category: "Anthropic", models: [{ id: SONNET, name: "Claude Sonnet", description: "" }] },
  { category: "OpenAI", models: [{ id: GPT, name: "GPT 5.6 Sol", description: "" }] },
];

const context: AgentConfigContext = {
  enabledModelOptions: OPTIONS,
  connections: listAuthConnections({
    enabledModels: [SONNET, GPT],
    providerStatuses: [
      { id: "anthropic", subscription: null, apiKey: { configured: true } },
      { id: "openai", subscription: null, apiKey: { configured: true } },
    ],
    accounts: [
      {
        id: ACCOUNT_ID,
        provider: "anthropic",
        displayName: "Work",
        externalAccountId: null,
        status: "active",
        createdBy: null,
        updatedBy: null,
        lastVerifiedAt: null,
        lastUsedAt: null,
        createdAt: 1,
        updatedAt: 1,
        archivedAt: null,
      },
    ],
    defaults: [],
    defaultsKnown: true,
    providerConnections: undefined,
  }),
};

const none: AgentSelection = {
  harness: "opencode",
  model: "",
  reasoningEffort: "",
  providerSelections: {},
};

function Harness({
  initial,
  variant = "global",
  inheritedHarness,
  onChange,
}: {
  initial: AgentSelection;
  variant?: "global" | "override";
  inheritedHarness?: "opencode" | "claude" | "codex";
  onChange?: (next: AgentSelection, change: AgentConfigChange) => void;
}) {
  const [selection, setSelection] = useState(initial);
  return (
    <>
      <AgentConfigFields
        idPrefix="test"
        selection={selection}
        context={context}
        variant={variant}
        inheritedHarness={inheritedHarness}
        onChange={(next, change) => {
          setSelection(next);
          onChange?.(next, change);
        }}
      />
      <output data-testid="selection">{JSON.stringify(selection)}</output>
    </>
  );
}

const current = () => JSON.parse(screen.getByTestId("selection").textContent ?? "{}");

async function choose(name: string, option: string | RegExp, index = 0) {
  fireEvent.click(screen.getByRole("combobox", { name }));
  fireEvent.click((await screen.findAllByRole("option", { name: option }))[index]);
}

function optionNames() {
  return within(screen.getByRole("listbox"))
    .getAllByRole("option")
    .map((option) => option.textContent);
}

describe("AgentConfigFields", () => {
  it("shows only the provider choice, as the system default, until one is chosen", () => {
    render(<Harness initial={none} />);

    expect(screen.getByRole("combobox", { name: "Authentication provider" })).toHaveTextContent(
      "System default"
    );
    expect(screen.queryByRole("combobox", { name: "Agent harness" })).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Default model" })).not.toBeInTheDocument();
  });

  it("lists the connections grouped by provider", () => {
    render(<Harness initial={none} />);
    fireEvent.click(screen.getByRole("combobox", { name: "Authentication provider" }));

    expect(optionNames()).toEqual([
      "System default",
      "API key · Default",
      "API key · Default",
      "Claude",
    ]);
    expect(screen.getByText("OpenAI")).toBeVisible();
    expect(screen.getByText("Anthropic")).toBeVisible();
  });

  it("fills in the harness and model from the chosen connection and limits what follows", async () => {
    render(<Harness initial={none} />);

    await choose("Authentication provider", "Claude");

    expect(current()).toEqual({
      harness: "claude",
      model: SONNET,
      reasoningEffort: "",
      providerSelections: { anthropic: { mode: "provider_account", accountId: ACCOUNT_ID } },
    });
    expect(screen.getByRole("combobox", { name: "Authentication provider" })).toHaveTextContent(
      "Anthropic · Claude"
    );
    fireEvent.click(screen.getByRole("combobox", { name: "Agent harness" }));
    expect(optionNames()).toEqual(["Claude Agent"]);
  });

  it("offers only the provider's models, and moves the model when the harness changes", async () => {
    render(<Harness initial={{ ...none, model: GPT }} />);

    fireEvent.click(screen.getByRole("combobox", { name: "Default model" }));
    expect(optionNames()).toEqual(["GPT 5.6 Sol"]);
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });

    await choose("Agent harness", "Codex");
    expect(current()).toMatchObject({ harness: "codex", model: GPT });
  });

  it("clears everything when the provider is cleared, so the level falls back to the default", async () => {
    const onChange = vi.fn();
    render(
      <Harness
        initial={{
          harness: "claude",
          model: SONNET,
          reasoningEffort: "high",
          providerSelections: { anthropic: { mode: "api_key" } },
        }}
        onChange={onChange}
      />
    );

    await choose("Authentication provider", "System default");

    expect(current()).toEqual(none);
    expect(onChange).toHaveBeenLastCalledWith(none, "provider-cleared");
  });

  it("lets an override inherit: no provider inherits everything, and the harness can stay inherited", async () => {
    render(
      <Harness
        variant="override"
        inheritedHarness="opencode"
        initial={{ ...none, harness: undefined }}
      />
    );
    expect(screen.getByRole("combobox", { name: "Authentication provider" })).toHaveTextContent(
      "Use global settings"
    );

    // Catalog order lists OpenAI before Anthropic; each provider has its own default key.
    await choose("Authentication provider", "API key · Default", 1);
    // The API key serves the inherited harness, so the override leaves it unset.
    expect(current().harness).toBeUndefined();
    fireEvent.click(screen.getByRole("combobox", { name: "Agent harness" }));
    expect(optionNames()).toEqual(["Inherit (OpenCode)", "OpenCode", "Claude Agent"]);
    fireEvent.keyDown(screen.getByRole("listbox"), { key: "Escape" });

    await choose("Authentication provider", "Use global settings");
    expect(current()).toEqual({ ...none, harness: undefined });
  });

  it("names the controls of an override row for what they override", async () => {
    render(<Harness variant="override" initial={{ ...none, harness: undefined, model: SONNET }} />);

    expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent("Claude Sonnet");
    expect(screen.getByRole("combobox", { name: "Reasoning effort" })).toBeInTheDocument();
  });

  describe("an override that inherits the pins of the level above", () => {
    const inherited = { anthropic: { mode: "provider_account" as const, accountId: ACCOUNT_ID } };

    function renderRow(harness: "opencode" | "claude") {
      render(
        <AgentConfigFields
          idPrefix="row"
          variant="override"
          layout="compact"
          selection={{ ...none, harness, model: SONNET }}
          context={context}
          authOverride={false}
          inheritedProviderSelections={inherited}
          onChange={vi.fn()}
        />
      );
      return screen.getByRole("combobox", { name: "Authentication provider" });
    }

    it("shows the inherited account where the harness can use it", () => {
      expect(renderRow("claude")).toHaveTextContent("Anthropic · Claude");
    });

    it("shows the API key the runtime falls back to where the harness cannot", () => {
      expect(renderRow("opencode")).toHaveTextContent("Anthropic · API key");
    });
  });
});
