# Prompt: sync the model catalog with models.dev

Paste everything below the line into an agent session opened on this repository. It is safe to run
repeatedly: it reads first, proposes, and only edits what the report supports.

---

You are keeping Open-Inspect's model catalog current with [models.dev](https://models.dev). Find
models that should be added, models that were retired, and metadata that drifted, then implement the
additions.

## 1. Gather facts (do not read models.dev by hand)

The models.dev payload is about 7 MB. Never open it in full. Run the diff script, which compares it
with `MODEL_CATALOG` in `packages/shared/src/models.ts` and prints a short report:

```bash
npm run models:diff                      # fetches https://models.dev/api.json?type=all
npm run models:diff -- --json            # same data, machine-readable
npm run models:diff -- --days 60         # narrower "recent" window (default 120)
npm run models:diff -- --source api.json # use a saved copy instead of fetching
```

Record the printed `Source SHA-256` and retrieval date. For a model you need to look at closely,
query only that entry, for example
`curl -s 'https://models.dev/api.json?type=all' | jq '.openai.models["gpt-6.2-sol"]'`.

For `opencode` and `opencode-go`, models.dev can lag the gateways, so confirm availability against
the live model lists. They are the source of truth for what a key can actually call:

```bash
curl -s https://opencode.ai/zen/v1/models | jq -r '.data[].id'          # Zen -> opencode/<id>
curl -s https://opencode.ai/inference/go/v1/models | jq -r '.data[] | select(.type=="chat") | .id'  # Go -> opencode-go/<id>
```

A shipped model absent from its live list is broken today, not merely deprecated. Treat a candidate
absent from the live list as not yet available and skip it.

The implemented providers are derived from the catalog's ID prefixes (`anthropic`, `openai`, `xai`,
`opencode`, `opencode-go`, `kimi-code-plan-global`, `zai-coding-plan`, `deepseek` today). A model ID
is `<provider>/<models.dev model id>`. The report's sections mean:

- **NEW**: in models.dev, not in the catalog, recent or newer than the shipped member of its family.
  Dated pins, `-latest` aliases, `-free`/`-contributor` tiers, deprecated, non-text, and
  non-tool-calling models are already filtered out.
- **MISSING UPSTREAM / DEPRECATED UPSTREAM**: shipped, but models.dev dropped or deprecated it.
- **EFFORT DRIFT**: the catalog's reasoning efforts differ from models.dev's `effort` option.
- **Providers we do not implement**: informational only.

## 2. Decide what to implement

Apply these rules in order and write the decision for each NEW model (add / skip, with the reason)
before editing anything.

1. **Skip** specialised or gated variants (for example `-healthcare`), previews with no stable
   release, and aliases of a model already shipped under another ID.
2. **Skip DUPLICATE ROUTE entries on Zen** (`opencode/*` that are also shipped as `anthropic/*`,
   `openai/*`, or `xai/*`). Zen is curated for third-party families (Kimi, GLM, Qwen, MiniMax,
   Gemini, DeepSeek). `opencode-go` mirrors the models Go serves, so a duplicate there is acceptable
   when it is on the live Go list above (`opencode-go/gpt-5.6-luna` and `opencode-go/grok-4.6` are
   precedent).
3. **First-party providers (`anthropic`, `openai`, `xai`) are always added** when the model is
   generally available. Pick the name and description in the voice of the neighbouring entries.
4. **Reasoning efforts**
   - `opencode` and `opencode-go`: copy the models.dev `effort` values exactly. A model with only a
     `toggle` or `budget_tokens` option gets no `reasoning` block. Efforts here are authoritative,
     and a `Default effort` is only set where the harness already sends one (the Gemini models).
   - `ReasoningEffort` has no `minimal` level, which models.dev lists for the Muse models. Do not
     silently drop it or widen the type. Flag every model affected and stop for the user's decision
     before implementing it: either leave `minimal` out or extend the type and every place that
     enumerates efforts. Do not omit `minimal` and continue on your own. Check this before adding
     any model that lists `minimal`; models without it follow the rules below.
   - `anthropic`, `openai`, `xai`: use the sibling model's shape (same family, previous version) and
     confirm against models.dev. Efforts here are our own contract, so treat EFFORT DRIFT as
     advisory and ask before changing an existing model.
   - `kimi-code-plan-global`, `zai-coding-plan`, `deepseek`: efforts are not forwarded today, so
     omit `reasoning` and leave existing drift alone.
5. **Codex** (`openai/*` only): add a `codex` block only when the pinned native Codex release in
   `packages/sandbox-images/toolchain.json` accepts the model. If you cannot establish that, do not
   add it and say so. Model the block on the same-family sibling (`default`, `additionalEfforts`).
6. **Never remove a shipped model automatically.** Removal strands saved preferences, automations,
   and integrations. List retired or deprecated models in the PR description with a proposed
   replacement. Only add a replacement mapping in `retiredModelReplacement` in `models.ts` if the
   user approves.
7. **New providers**: do not implement them. They need credentials, auth, and routing work. Report
   them only if a missing model family is clearly first-party.
8. **`enabledByDefault`** stays as the group already defines it. Do not change it. Do not change the
   `default: true` model.

If there is nothing to add, stop and say so. Do not edit files to touch up drift.

## 3. Implement (one atomic change per run)

For every added model, update **all** of these. Tests enforce the alignment, so a missed file fails
CI.

1. `packages/shared/src/models.ts`: add the entry to the right `MODEL_CATALOG` group, in the group's
   existing display order (newest of a family next to its siblings; `opencode-go` mirrors Go's
   order).
2. `packages/shared/src/models.test.ts`: add the ID to the provider's list constant
   (`ANTHROPIC_MODELS`, `OPENAI_MODELS`, `ZEN_MODELS`, `GO_MODELS`, and so on), plus any
   case-specific expectations.
3. `packages/shared/src/harnesses.test.ts`: for a model with a `codex` block, add a row to the
   "Codex pinned native compatibility" table (`[id, defaultEffort, hasMax]`).
4. `packages/sandbox-runtime/tests/fixtures/opencode-gateway-efforts.json`: for a new `opencode/*`
   or `opencode-go/*` model that has efforts, add its ID and effort list. A test compares the file
   to the catalog.
5. `docs/AVAILABLE_MODELS.md` and `packages/docs/content/docs/models/choosing-a-model.mdx`: add a
   row in catalog order to the provider table. For a Codex-capable OpenAI model, also add a row to
   the Codex effort table in `choosing-a-model.mdx`. Keep prettier's column alignment.
6. `packages/sandbox-runtime/tests/fixtures/reasoning-models.json`: optional. It is a frozen subset
   of models.dev used by the price tests. Add the model's entry only when a test needs its price or
   shape.
7. `CHANGELOG.md`: add a dated entry at the top (today's date, newest first) in the existing style,
   for example "**GPT-6.2 Astra and Sol.** Adds `openai/gpt-6.2-astra` and `openai/gpt-6.2-sol` to
   the model picker...". Group models released together.

Follow `AGENTS.md`: build `@open-inspect/shared` before dependents, use a conventional commit
(`feat: add <model> model support`), keep the subject under 72 characters, and put the detail in the
PR body.

## 4. Verify

```bash
npm run build -w @open-inspect/shared
npm test -w @open-inspect/shared
npm run test:integration -w @open-inspect/control-plane   # only if preferences/validation code changed
cd packages/sandbox-runtime && pytest tests/ -q           # fixture and price tests
npm run lint:fix && npm run format
npm run typecheck
npm run models:diff                                       # the added models must no longer appear as NEW
```

## 5. Report

Finish with:

- The models.dev retrieval date and `Source SHA-256`.
- A table of every NEW model with the decision (added / skipped) and the reason.
- Retired or deprecated models and proposed replacements, not yet applied.
- Effort drift needing a human decision.
- Shipped models missing from the live Zen or Go list (these fail at runtime).
- Anything you could not verify (especially Codex support).
