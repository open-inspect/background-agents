import { describe, expect, it } from "vitest";
import { configuredCardEmoji, resolveCardEmoji, type CardEmoji } from "./emoji";
import {
  desiredReaction as desiredReactionWith,
  effectiveState,
  formatPullRequestTitle,
  renderCard as renderCardWith,
} from "./render";
import { CARD_STATES, newCard, type CardPullRequest, type CardState } from "./state";

const WEB = "https://app.test";
const EMOJI = configuredCardEmoji(undefined);

function renderCard(
  card: CardState,
  step: Parameters<typeof renderCardWith>[1],
  web: string | undefined,
  emoji: CardEmoji = EMOJI
) {
  return renderCardWith(card, step, web, emoji);
}

function desiredReaction(
  card: CardState,
  step: Parameters<typeof desiredReactionWith>[1],
  emoji: CardEmoji = EMOJI
) {
  return desiredReactionWith(card, step, emoji);
}

function card(overrides: Partial<CardState> = {}): CardState {
  return {
    ...newCard({
      sessionId: "session-1",
      channel: "C123",
      threadTs: "111.222",
      cardTs: "222.333",
      originTs: "111.222",
      requesterSlackId: "U123",
      repoFullName: "acme/app",
      contextLines: [],
      messageId: "msg-1",
      now: 1000,
    }),
    ...overrides,
  };
}

function pr(overrides: Partial<CardPullRequest> = {}): CardPullRequest {
  return {
    number: 42,
    repo: "acme/app",
    title: "Fix retry backoff",
    lifecycle: "open",
    isDraft: false,
    seenAt: 1,
    ...overrides,
  };
}

function actionIds(rendered: ReturnType<typeof renderCard>): string[] {
  const actions = rendered.blocks.find((block) => block.type === "actions") as
    { elements: Array<{ action_id: string }> } | undefined;
  return actions?.elements.map((element) => element.action_id) ?? [];
}

const json = (value: unknown) => JSON.stringify(value);

describe("renderCard", () => {
  it("labels the state in the header and the notification fallback", () => {
    const rendered = renderCard(card({ state: "failed" }), null, WEB);
    expect(json(rendered.blocks[0])).toContain(":x: *Failed*  ·  acme/app");
    expect(rendered.text).toBe("Failed: acme/app");
  });

  it("matrix: Stop only while the session can be stopped, View session always", () => {
    const expected: Record<(typeof CARD_STATES)[number], string[]> = {
      queued: ["view_session", "stop_session"],
      working: ["view_session", "stop_session"],
      done: ["view_session"],
      failed: ["view_session"],
      stopped: ["view_session"],
    };
    for (const state of CARD_STATES) {
      expect(actionIds(renderCard(card({ state }), null, WEB))).toEqual(expected[state]);
    }
  });

  it("puts the session id on Stop and links View session to the web app", () => {
    const rendered = renderCard(card({ state: "working" }), null, WEB);
    expect(json(rendered.blocks)).toContain('"value":"session-1"');
    expect(json(rendered.blocks)).toContain("https://app.test/session/session-1");
  });

  it("offers no View session without a web app url", () => {
    expect(actionIds(renderCard(card({ state: "working" }), null, undefined))).toEqual([
      "stop_session",
    ]);
  });

  it("shows the step line only while working, escaped", () => {
    const step = { text: "Editing <!channel> & `x`", at: 2000 };
    const working = renderCard(card({ state: "working" }), step, WEB);
    expect(json(working.blocks)).toContain("Editing &lt;!channel&gt; &amp; `x`");
    expect(working.text).toContain("Editing &lt;!channel&gt;");
    expect(json(renderCard(card({ state: "done" }), step, WEB).blocks)).not.toContain("Editing");
  });

  it("reads as working once a step newer than the state change arrives", () => {
    const queued = card({ state: "queued", stateAt: 1000 });
    expect(effectiveState(queued, null)).toBe("queued");
    expect(effectiveState(queued, { text: "", at: 999 })).toBe("queued");
    expect(effectiveState(queued, { text: "", at: 1000 })).toBe("working");
    expect(actionIds(renderCard(queued, { text: "", at: 1500 }, WEB))).toContain("stop_session");
  });

  it("says who stopped it and who started it, and keeps the launch context lines", () => {
    const rendered = renderCard(
      card({
        state: "stopped",
        stopRequestedBy: "U999",
        contextLines: ["Session defaults: Opus · high reasoning"],
      }),
      null,
      WEB
    );
    const text = json(rendered.blocks);
    expect(text).toContain("Stop requested by <@U999>");
    expect(text).toContain("Started by <@U123>");
    expect(text).toContain("Session defaults: Opus · high reasoning");
  });

  it("escapes the repository label", () => {
    expect(json(renderCard(card({ repoFullName: "<!here> & co" }), null, WEB).blocks[0])).toContain(
      "&lt;!here&gt; &amp; co"
    );
  });

  describe("pull request rows", () => {
    it("shows open, merged and closed rows with their emoji and links", () => {
      const rendered = renderCard(
        card({
          state: "done",
          prs: {
            "https://x/pull/1": pr({ number: 1, seenAt: 1 }),
            "https://x/pull/2": pr({
              number: 2,
              lifecycle: "merged",
              seenAt: 2,
              title: "Add jitter",
            }),
            "https://x/pull/3": pr({ number: 3, lifecycle: "closed", seenAt: 3, title: undefined }),
            "https://x/pull/4": pr({ number: 4, isDraft: true, seenAt: 4 }),
          },
        }),
        null,
        WEB
      );
      const section = rendered.blocks.find((block) =>
        (block.text as { text?: string } | undefined)?.text?.includes("pull/1")
      ) as { text: { text: string } };
      expect(section.text.text.split("\n")).toEqual([
        ":pr-open: <https://x/pull/1|#1 Fix retry backoff>  open",
        ":pr-merged: <https://x/pull/2|#2 Add jitter>  merged",
        ":pr-closed: <https://x/pull/3|#3>  closed",
        ":pr-draft: <https://x/pull/4|#4 Fix retry backoff>  open (draft)",
      ]);
    });

    it("sends Open PR to the newest open pull request, else the newest", () => {
      const open = renderCard(
        card({
          state: "done",
          prs: {
            "https://x/pull/1": pr({ number: 1, seenAt: 1 }),
            "https://x/pull/2": pr({ number: 2, lifecycle: "merged", seenAt: 2 }),
          },
        }),
        null,
        WEB
      );
      expect(json(open.blocks)).toContain('"url":"https://x/pull/1"');
      const none = renderCard(
        card({
          state: "done",
          prs: {
            "https://x/pull/1": pr({ number: 1, lifecycle: "merged", seenAt: 1 }),
            "https://x/pull/2": pr({ number: 2, lifecycle: "closed", seenAt: 2 }),
          },
        }),
        null,
        WEB
      );
      expect(json(none.blocks)).toContain('"url":"https://x/pull/2"');
      expect(actionIds(none)).toEqual(["view_session", "open_pr"]);
    });

    it("shows no pull request section or Open PR button without pull requests", () => {
      const rendered = renderCard(card({ state: "done" }), null, WEB);
      expect(actionIds(rendered)).toEqual(["view_session"]);
      expect(json(rendered.blocks)).not.toContain("pr-");
    });

    it("caps the rows and counts the rest", () => {
      const prs: Record<string, CardPullRequest> = {};
      for (let i = 1; i <= 8; i++) prs[`https://x/pull/${i}`] = pr({ number: i, seenAt: i });
      const rendered = renderCard(card({ state: "done", prs }), null, WEB);
      const text = json(rendered.blocks);
      expect(text).toContain("pull/8");
      expect(text).not.toContain("pull/2|");
      expect(text).toContain("_+2 more in the session_");
    });

    it("keeps a hostile title inside its link label: no mention, no early end of the link", () => {
      const rendered = renderCard(
        card({
          state: "done",
          prs: { "https://x/pull/1": pr({ title: "<!channel> a>|b <@U1> | c" }) },
        }),
        null,
        WEB
      );
      const row = (rendered.blocks[2].text as { text: string }).text;
      expect(row).toBe(
        ":pr-open: <https://x/pull/1|#42 &lt;!channel&gt; a&gt;¦b &lt;@U1&gt; ¦ c>  open"
      );
    });

    it("flattens, escapes and truncates titles", () => {
      const rendered = renderCard(
        card({
          state: "done",
          prs: {
            "https://x/pull/1": pr({ title: `a <!channel>\n${"x".repeat(200)}` }),
          },
        }),
        null,
        WEB
      );
      const text = json(rendered.blocks);
      expect(text).toContain("a &lt;!channel&gt; xxx");
      expect(text).not.toContain("\\n#");
      expect(text).toContain("…");
      expect(text).not.toContain("x".repeat(100));
    });
  });
});

describe("desiredReaction", () => {
  const merged = { "https://x/1": pr({ lifecycle: "merged" }) };
  const closed = { "https://x/1": pr({ lifecycle: "closed" }) };
  const open = { "https://x/1": pr() };

  it.each([
    ["queued", {}, "eyes"],
    ["working", {}, "eyes"],
    ["working", open, "eyes"],
    ["failed", {}, "x"],
    ["failed", open, "x"],
    ["stopped", {}, "octagonal_sign"],
    ["done", {}, "white_check_mark"],
    ["done", open, "pr-open"],
    ["done", merged, "pr-merged"],
    ["done", closed, "pr-closed"],
    ["done", { ...open, "https://x/2": pr({ lifecycle: "merged" }) }, "pr-open"],
    ["done", { ...closed, "https://x/2": pr({ lifecycle: "merged" }) }, "pr-merged"],
  ] as const)("%s with %j gives %s", (state, prs, expected) => {
    expect(desiredReaction(card({ state, prs: { ...prs } }), null)).toBe(expected);
  });

  it("treats a starting card with a fresh step as working", () => {
    expect(desiredReaction(card({ state: "queued", stateAt: 1 }), { text: "", at: 5 })).toBe(
      "eyes"
    );
  });
});

describe("formatPullRequestTitle", () => {
  it("flattens whitespace, escapes mrkdwn and truncates", () => {
    expect(formatPullRequestTitle("a <!channel>\n& b", 100)).toBe("a &lt;!channel&gt; &amp; b");
    const clipped = formatPullRequestTitle("x".repeat(400), 20);
    expect(clipped).toHaveLength(20);
    expect(clipped.endsWith("…")).toBe(true);
  });

  it("is empty without a title", () => {
    expect(formatPullRequestTitle(undefined, 20)).toBe("");
  });
});

describe("custom and fallback emoji", () => {
  const prs = {
    "https://x/1": pr({ number: 1, seenAt: 1 }),
    "https://x/2": pr({ number: 2, seenAt: 2, isDraft: true }),
    "https://x/3": pr({ number: 3, seenAt: 3, lifecycle: "merged" }),
    "https://x/4": pr({ number: 4, seenAt: 4, lifecycle: "closed" }),
  };

  it("renders rows with the configured names", () => {
    const emoji = configuredCardEmoji({ prOpen: "octicon-open", prMerged: "merged" });
    const text = json(renderCard(card({ state: "done", prs }), null, WEB, emoji).blocks);
    expect(text).toContain(":octicon-open: <https://x/1|");
    expect(text).toContain(":pr-draft: <https://x/2|");
    expect(text).toContain(":merged: <https://x/3|");
    expect(text).toContain(":pr-closed: <https://x/4|");
  });

  it("renders rows with the standard fallbacks for names known to be missing", () => {
    const emoji = resolveCardEmoji(
      configuredCardEmoji(undefined),
      new Set(["pr-open", "pr-draft", "pr-merged", "pr-closed"])
    );
    const text = json(renderCard(card({ state: "done", prs }), null, WEB, emoji).blocks);
    expect(text).toContain(":large_green_circle: <https://x/1|");
    expect(text).toContain(":white_circle: <https://x/2|");
    expect(text).toContain(":large_purple_circle: <https://x/3|");
    expect(text).toContain(":black_circle: <https://x/4|");
  });

  it("falls back only for the names that are missing", () => {
    const emoji = resolveCardEmoji(configuredCardEmoji(undefined), new Set(["pr-merged"]));
    expect(emoji).toMatchObject({ prOpen: "pr-open", prMerged: "large_purple_circle" });
  });

  it("uses the configured names for the state reaction", () => {
    const emoji = configuredCardEmoji({ working: "hourglass", failed: "boom", done: "tada" });
    expect(desiredReaction(card({ state: "working" }), null, emoji)).toBe("hourglass");
    expect(desiredReaction(card({ state: "failed" }), null, emoji)).toBe("boom");
    expect(desiredReaction(card({ state: "done" }), null, emoji)).toBe("tada");
  });

  it("uses the draft emoji only while every open pull request is a draft", () => {
    const draft = { "https://x/2": pr({ isDraft: true }) };
    expect(desiredReaction(card({ state: "done", prs: draft }), null)).toBe("pr-draft");
    expect(
      desiredReaction(
        card({ state: "done", prs: { ...draft, "https://x/1": pr({ number: 1 }) } }),
        null
      )
    ).toBe("pr-open");
  });
});

describe("long text is clamped", () => {
  it("clamps the step, repository label, context lines and fallback text", () => {
    const rendered = renderCard(
      card({
        state: "working",
        repoFullName: "r".repeat(500),
        contextLines: ["c".repeat(2000)],
      }),
      { text: "s".repeat(2000), at: 5000 },
      WEB
    );
    const blocks = json(rendered.blocks);
    expect(blocks).not.toContain("s".repeat(201));
    expect(blocks).not.toContain("r".repeat(121));
    expect(blocks).not.toContain("c".repeat(301));
    expect(rendered.text.length).toBeLessThanOrEqual(300);
  });
});
