---
name: onboard-repository
description:
  Onboard a repository to Open-Inspect by writing and verifying its lifecycle scripts, then suggest
  starter tasks
---

# onboard-repository

Use this skill when asked to onboard a repository. The goal is that every later session in this
repository starts with dependencies installed and with install, build, lint and test commands that
work, and that the person leaves with a few concrete tasks they can start in one click.

## Background

Open-Inspect runs two optional scripts from the repository root, on the repository's default branch:

- `.openinspect/setup.sh` provisions the sandbox: system packages, language toolchains, dependency
  installs, builds and cache warming. It runs when a pre-built image is built and on a fresh session
  boot without an image. `OPENINSPECT_BOOT_MODE` is `build` during image builds and `fresh` on a
  fresh boot, so heavy cache warming can run only in `build`. A non-zero exit fails an image build,
  so sessions get no new image; on a fresh boot it is only a warning and the boot continues with a
  half-provisioned sandbox. Either way, a failing `setup.sh` is a bug to fix.
- `.openinspect/start.sh` runs on every session start, after setup, for per-session runtime work
  such as starting a database or a dev server in the background. A failure in the session's first
  repository ends the boot, so keep it small and reliable.

Both run with `bash` from the repository root with the sandbox's environment, including the
repository's secrets. Their output is not shown to the person, so make failures obvious from the
exit code. Never write secret values into either script or into the repository.

## Workflow

1. **Read the repository.** Find how it is installed, built, linted and tested: README,
   CONTRIBUTING, AGENTS.md or CLAUDE.md, package manifests and lockfiles, Makefile or task runner
   files, CI workflows (they are usually the most accurate source), Dockerfiles and toolchain
   version files (`.nvmrc`, `.node-version`, `.python-version`, `.tool-versions`,
   `rust-toolchain.toml`, `go.mod`). Read existing `.openinspect/` scripts first and improve them
   rather than replace them.
2. **Compare with the sandbox.** Check the versions of the toolchains the repository needs against
   what is installed. Note any missing system packages or services.
3. **Run each step by hand.** Install, build, lint, typecheck and test, in the order CI uses. Fix
   sandbox problems (a missing toolchain, a missing package, a service that must run) in the
   scripts, not by changing application code. If the full test suite is very long, run a
   representative subset and say which.
4. **Write the scripts.**
   - `setup.sh`: start with `#!/usr/bin/env bash` and `set -euo pipefail`. Make it idempotent and
     safe to run again. Install toolchains and dependencies using the lockfile (`npm ci`,
     `uv sync --frozen`, `bundle install`, and so on). Build what the tests need. Guard expensive
     cache warming with `if [ "${OPENINSPECT_BOOT_MODE:-}" = "build" ]`.
   - `start.sh`: only when the repository needs something running per session. Start long-running
     processes in the background and return promptly.
5. **Verify the scripts as a whole.** Run `bash .openinspect/setup.sh` (and `start.sh` if you wrote
   one) from a clean state as far as the sandbox allows, then run the build and test commands again.
   If `setup.sh` has a build-only branch, also run
   `OPENINSPECT_BOOT_MODE=build bash .openinspect/setup.sh`, since a failure there fails the image
   build. Say in your summary if you could only run the steps one by one.
6. **Record the commands for agents.** If the repository has an AGENTS.md or CLAUDE.md, make sure it
   lists the verified install, build, lint and test commands. Do not create one only for this.
7. **Open a pull request** with the script changes, unless nothing needed to change. Describe what
   each script does and what you verified.
8. **Pick starter tasks.** Choose two to four small, concrete, verifiable tasks you noticed while
   working: a warning printed on every test run, a deprecated API, a lint warning, a flaky or
   skipped test, an outdated dependency with a known fix. Prefer tasks that touch one area and can
   be checked with a command you ran. Do not invent work you did not observe.

## Final message

End with one message in this shape, using these bold labels:

```markdown
I onboarded `owner/repo` on `branch`, and its install, build, lint and test commands pass in the
sandbox. [Say if any did not, and why.]

**What I changed:** what `setup.sh` and `start.sh` now do, and why. Link the pull request.

**Results:**

- **Lint and formatting:** ...
- **Builds:** ...
- **Tests:** counts per suite, and anything you skipped.

**Still open:** problems you saw but did not fix.

**Starter tasks:**

- [Short imperative title](/?repository=owner%2Frepo&source=onboarding_starter_task&prompt=...): one
  line on what is wrong and where, with a file path.
```

Each starter task is a markdown link to `/` with these query parameters, URL-encoded:

- `repository`: the full `owner/name` of the repository.
- `source`: `onboarding_starter_task`.
- `prompt`: a complete, self-contained prompt for a new session. Say what is wrong, where (files and
  line numbers), what done looks like, the command that verifies it, and end with "Open a PR."

Encode the query with a real URL encoder (for example
`python3 -c 'import sys, urllib.parse; print(urllib.parse.urlencode({"repository": sys.argv[1], "source": "onboarding_starter_task", "prompt": sys.argv[2]}))' owner/repo "Prompt text"`)
rather than by hand. Opening a link fills in the new-session composer with the repository and the
prompt; the person reviews it and presses Send, so nothing starts without them.

## Success Criteria

1. Every install, build, lint and test command you report was run in this session, and the summary
   says which passed.
2. `.openinspect/setup.sh` exists and exits 0 when run from the repository root, or the summary says
   why it could not.
3. A pull request is open for any script changes.
4. The final message has two to four starter-task links in the format above.
