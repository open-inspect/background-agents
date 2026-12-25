# ADR 0001: Single-Provider SCM Deployment and Boundary Rules

## Status

Accepted

## Context

Open-Inspect currently runs with GitHub as the only production SCM integration, while external
contributors have requested Bitbucket support. The codebase already has a `SourceControlProvider`
abstraction, but GitHub-specific details can still leak into non-provider layers if not guarded.

The team decision is to keep deployments single-provider. We need a safe foundation that preserves
existing GitHub behavior and prevents unsafe coupling during future provider contributions.

## Decision

1. **Single provider per deployment**
   - Deployment config (`SCM_PROVIDER`) selects the provider.
   - No per-session provider state is persisted.

2. **Fail fast for unimplemented providers**
   - Each route declares the providers it supports. If `SCM_PROVIDER` resolves to a provider a route
     does not support, control-plane returns an explicit `501 Not Implemented` response.
   - `bitbucket` has a provider implementation, but only provider-agnostic routes (skill import,
     skill repository assignment, repository memories and team repository grants) use it so far.
     Granting a team a single repository also needs the repository listing, which does not support
     `bitbucket` yet, so only grants of every repository are usable.
   - Work that starts outside a route must make the same check: automations refuse to open
     repositories, and scheduled image rebuilds are skipped, when the provider cannot serve sandbox
     git credentials.

3. **Provider/auth boundary rules**
   - Provider-specific PR URL, push-transport construction, and sandbox credential-helper auth must
     live in provider implementations.
   - Direct GitHub API base URL usage is limited to approved auth/provider modules.

4. **Guardrails enforced by code review + focused tests**
   - Provider boundary expectations are documented and validated through provider/factory tests.

## Consequences

### Positive

- Minimizes migration risk by avoiding schema/API expansion.
- Keeps GitHub paths stable and auditable.
- Gives contributors a clear and safe insertion point for future providers.

### Negative

- Multi-provider-per-deployment use cases are intentionally unsupported.
- A future shift to multi-provider would require a new ADR and migration plan.

## Follow-Up Rules for Provider Contributions

- Add new provider logic under `packages/control-plane/src/source-control/providers`.
- Register provider in factory and env resolver.
- Do not add provider-specific URL/token logic to router/session/slack layers.
- Implement `generateCredentialHelperAuth` before enabling helper-backed sandbox git auth for the
  provider.
