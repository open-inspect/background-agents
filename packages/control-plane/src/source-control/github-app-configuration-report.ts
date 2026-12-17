/**
 * Turns what GitHub reports about the deployment's App into the settings-page report: which
 * features the deployment uses decides what is required, the comparison finds what is missing, and
 * installation-level and webhook problems are added with the fix for each.
 */

import {
  GITHUB_AUTOFIX_DEFAULTS,
  type GitHubBotSettings,
  type GitHubGlobalConfig,
  type ResolvedGitHubAutofixSettings,
} from "@open-inspect/shared/types/integrations";
import {
  evaluateGitHubAppRequirements,
  type GitHubAppUsage,
} from "@open-inspect/shared/github-app-requirements";
import type {
  GitHubAppConfigurationReport,
  GitHubAppProblem,
} from "@open-inspect/shared/types/github-app-configuration";
import type {
  GitHubAppIntrospectionFailure,
  GitHubAppRegistration,
  GitHubAppSnapshot,
} from "../auth/github-app-introspection";

type GitHubAppCheckFailure = GitHubAppIntrospectionFailure | { kind: "credentials_missing" };

/** What the deployment has configured that decides which GitHub grants it needs. */
export interface GitHubAppUsageSources {
  global: GitHubGlobalConfig | null;
  repoOverrides: readonly { repo: string; settings: GitHubBotSettings }[];
  /** `event_type` of each enabled GitHub-event automation, such as `workflow_run.completed`. */
  automationEventTypes: readonly string[];
  commitStatusAutomations: boolean;
}

export interface GitHubAppReportInput {
  now: Date;
  installationId: string;
  outcome:
    { ok: true; snapshot: GitHubAppSnapshot } | { ok: false; failure: GitHubAppCheckFailure };
  /** Null when the settings and automations could not be read. */
  usageSources: GitHubAppUsageSources | null;
  /** Lowercase `owner/name` of the repositories cached for the installation; null when unknown. */
  accessibleRepositories: ReadonlySet<string> | null;
}

interface AutofixScope {
  repo: string | null;
  autofix: ResolvedGitHubAutofixSettings;
}

/** The Autofix settings in force at the global level and for each repository override. */
function autofixScopes(sources: GitHubAppUsageSources): AutofixScope[] {
  const enabledRepos = sources.global?.enabledRepos;
  const base = { ...GITHUB_AUTOFIX_DEFAULTS, ...sources.global?.defaults?.autofix };
  const scopes: AutofixScope[] = [];
  if (!enabledRepos || enabledRepos.length > 0) {
    scopes.push({ repo: null, autofix: base });
  }
  for (const { repo, settings } of sources.repoOverrides) {
    if (enabledRepos && !enabledRepos.includes(repo.toLowerCase())) continue;
    scopes.push({
      repo,
      autofix: {
        ...base,
        ...settings.autofix,
        allowedReviewBots: settings.autofix?.allowedReviewBots ?? base.allowedReviewBots,
      },
    });
  }
  return scopes.filter(({ autofix }) => autofix.enabled);
}

export function deriveGitHubAppUsage(
  sources: GitHubAppUsageSources | null,
  webhookConfigured: boolean | null
): GitHubAppUsage {
  const scopes = sources ? autofixScopes(sources) : [];
  return {
    webhookConfigured,
    autofixReviews: scopes.some(({ autofix }) => autofix.reviewsEnabled),
    autofixPrComments: scopes.some(({ autofix }) => autofix.prCommentsEnabled),
    automationEvents: [
      ...new Set((sources?.automationEventTypes ?? []).map((type) => type.split(".")[0])),
    ],
    commitStatusAutomations: sources?.commitStatusAutomations ?? false,
  };
}

const SLUG_PATTERN = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

/** The App's settings page, which differs by owner type; null when the owner cannot be told. */
export function appSettingsUrl(app: GitHubAppRegistration): string | null {
  const { slug, ownerLogin, ownerType } = app;
  if (!slug || !SLUG_PATTERN.test(slug)) return null;
  if (ownerType === "User") return `https://github.com/settings/apps/${slug}`;
  if (!ownerLogin || !SLUG_PATTERN.test(ownerLogin)) return null;
  if (ownerType === "Organization") {
    return `https://github.com/organizations/${ownerLogin}/settings/apps/${slug}`;
  }
  if (ownerType === "Enterprise") {
    return `https://github.com/enterprises/${ownerLogin}/settings/apps/${slug}`;
  }
  return null;
}

function githubUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.hostname === "github.com" ? url.toString() : null;
  } catch {
    return null;
  }
}

function failureProblem(failure: GitHubAppCheckFailure): GitHubAppProblem {
  switch (failure.kind) {
    case "credentials_missing":
      return {
        code: "credentials_missing",
        severity: "error",
        message:
          "The control plane has no GitHub App credentials. Set GITHUB_APP_ID, GITHUB_APP_PRIVATE_KEY and GITHUB_APP_INSTALLATION_ID.",
      };
    case "private_key_invalid":
      return {
        code: "private_key_invalid",
        severity: "error",
        message:
          "The GitHub App private key could not be used to sign a token. Cloudflare Workers need PKCS#8 (-----BEGIN PRIVATE KEY-----); convert it with: openssl pkcs8 -topk8 -inform PEM -outform PEM -nocrypt.",
      };
    case "authentication_failed":
      return {
        code: "app_authentication_failed",
        severity: "error",
        message:
          "GitHub rejected the App's credentials. Check that GITHUB_APP_ID belongs to the App the private key was generated for, and that the control plane's clock is accurate.",
      };
    case "rate_limited":
      return {
        code: "rate_limited",
        severity: "error",
        message: failure.resetAt
          ? `GitHub's rate limit was reached. Try again after ${failure.resetAt}.`
          : "GitHub's rate limit was reached. Try again in a few minutes.",
      };
    case "unreachable":
      return {
        code: "github_unreachable",
        severity: "error",
        message:
          "The control plane could not reach the GitHub API. Check its network access and try again.",
      };
    case "github_error":
      return {
        code: "github_error",
        severity: "error",
        message:
          failure.status === null
            ? "GitHub returned a response the check could not read."
            : `GitHub answered with an unexpected status (${failure.status}). Try again shortly.`,
      };
  }
}

/** Autofix entries that GitHub's REST logins can never equal, which are matched exactly. */
function reviewBotLoginProblem(sources: GitHubAppUsageSources): GitHubAppProblem | null {
  const suspect = new Set<string>();
  for (const { autofix } of autofixScopes(sources)) {
    if (!autofix.reviewsEnabled) continue;
    for (const login of autofix.allowedReviewBots) {
      if (!/\[bot\]$/i.test(login)) suspect.add(login);
    }
  }
  if (suspect.size === 0) return null;
  return {
    code: "review_bot_login_format",
    severity: "warning",
    message: `Autofix allowed review bots must match the login GitHub's REST API returns, which ends in "[bot]" for an App: use "copilot-pull-request-reviewer[bot]", not "copilot". These entries will never match: ${[...suspect].join(", ")}.`,
  };
}

function installationProblems(
  input: GitHubAppReportInput,
  snapshot: GitHubAppSnapshot,
  sources: GitHubAppUsageSources | null
): GitHubAppProblem[] {
  const problems: GitHubAppProblem[] = [];
  const { installation } = snapshot;

  if (!installation) {
    const others = snapshot.otherInstallations;
    problems.push({
      code: "installation_not_found",
      severity: "error",
      message:
        `Installation ${input.installationId} (GITHUB_APP_INSTALLATION_ID) does not exist for this App.` +
        (others.length > 0
          ? ` The App is installed as: ${others
              .map(({ id, accountLogin }) => `${accountLogin ?? "unknown account"} (${id})`)
              .join(", ")}.`
          : " The App has no installations; install it on the account that owns your repositories."),
    });
    return problems;
  }

  if (installation.suspendedAt) {
    problems.push({
      code: "installation_suspended",
      severity: "error",
      message: `The installation was suspended on ${installation.suspendedAt}. GitHub blocks the App's API access and webhooks until the account owner unsuspends it.`,
    });
  }

  if (installation.repositorySelection === "selected") {
    problems.push({
      code: "repository_selection_limited",
      severity: "info",
      message:
        "The installation only has access to the repositories selected when it was installed. Add repositories in the installation settings to make more available.",
    });
    const referenced = new Set(
      [
        ...(sources?.global?.enabledRepos ?? []),
        ...(sources?.repoOverrides.map(({ repo }) => repo) ?? []),
      ].map((repo) => repo.toLowerCase())
    );
    const inaccessible = input.accessibleRepositories
      ? [...referenced].filter((repo) => !input.accessibleRepositories!.has(repo)).sort()
      : [];
    if (inaccessible.length > 0) {
      problems.push({
        code: "repositories_not_accessible",
        severity: "warning",
        message: `GitHub bot settings refer to repositories the installation cannot access: ${inaccessible.join(", ")}.`,
      });
    }
  }
  return problems;
}

function webhookProblems(snapshot: GitHubAppSnapshot, usage: GitHubAppUsage): GitHubAppProblem[] {
  const problems: GitHubAppProblem[] = [];
  if (usage.webhookConfigured === false) {
    const needsWebhook =
      usage.autofixReviews ||
      usage.autofixPrComments ||
      usage.automationEvents.length > 0 ||
      usage.commitStatusAutomations;
    problems.push(
      needsWebhook
        ? {
            code: "webhook_not_configured",
            severity: "error",
            message:
              "The App has no webhook URL, so GitHub delivers no events: Autofix and GitHub automations cannot trigger. Set the webhook URL to the GitHub bot's /webhooks/github endpoint.",
          }
        : {
            code: "webhook_not_configured",
            severity: "info",
            message:
              "The App has no webhook URL, so the GitHub bot receives no events. This is expected when the GitHub bot is not deployed.",
          }
    );
  }
  const deliveries = snapshot.deliveries;
  if (deliveries && deliveries.failed > 0) {
    const recent = deliveries.failures[0];
    problems.push({
      code: "webhook_deliveries_failing",
      severity: "warning",
      message: `${deliveries.failed} of the last ${deliveries.checked} webhook deliveries failed (most recent: ${recent.event}${recent.action ? `.${recent.action}` : ""} answered ${recent.statusCode || "no response"}). Check the webhook secret and that the GitHub bot is deployed.`,
    });
  }
  return problems;
}

export function buildGitHubAppConfigurationReport(
  input: GitHubAppReportInput
): GitHubAppConfigurationReport {
  const checkedAt = input.now.toISOString();
  if (!input.outcome.ok) {
    return {
      checkedAt,
      status: "unavailable",
      comparedAgainst: null,
      app: null,
      installation: null,
      webhook: null,
      events: [],
      permissions: [],
      problems: [failureProblem(input.outcome.failure)],
    };
  }

  const { snapshot } = input.outcome;
  const webhookConfigured = snapshot.webhook ? snapshot.webhook.url !== null : null;
  const usage = deriveGitHubAppUsage(input.usageSources, webhookConfigured);
  const { events, permissions } = evaluateGitHubAppRequirements(usage, {
    app: snapshot.app,
    installation: snapshot.installation ?? undefined,
  });

  const problems: GitHubAppProblem[] = [
    ...installationProblems(input, snapshot, input.usageSources),
    ...webhookProblems(snapshot, usage),
  ];
  if (input.usageSources) {
    const botLogins = reviewBotLoginProblem(input.usageSources);
    if (botLogins) problems.push(botLogins);
  } else {
    problems.push({
      code: "usage_unavailable",
      severity: "warning",
      message:
        "The GitHub bot settings and automations could not be read, so features in use may be listed as recommended instead of required.",
    });
  }

  const items = [...events, ...permissions];
  const unmet = (severity: "required" | "recommended") =>
    items.some((item) => item.severity === severity && item.state !== "ok");
  const status = (() => {
    if (problems.some(({ severity }) => severity === "error") || unmet("required")) {
      return "action_required" as const;
    }
    if (problems.some(({ severity }) => severity === "warning") || unmet("recommended")) {
      return "warnings" as const;
    }
    return "ok" as const;
  })();

  const { app, installation } = snapshot;
  const settingsUrl = appSettingsUrl(app);
  return {
    checkedAt,
    status,
    comparedAgainst: installation ? "installation" : "app",
    app: {
      id: app.id,
      slug: app.slug,
      name: app.name,
      owner: { login: app.ownerLogin, type: app.ownerType },
      settingsUrl,
      permissionsUrl: settingsUrl && `${settingsUrl}/permissions`,
    },
    installation: installation && {
      id: installation.id,
      accountLogin: installation.accountLogin,
      accountType: installation.accountType,
      repositorySelection: installation.repositorySelection,
      suspended: installation.suspendedAt !== null,
      suspendedAt: installation.suspendedAt,
      settingsUrl: githubUrl(installation.htmlUrl),
    },
    webhook: snapshot.webhook && {
      url: snapshot.webhook.url,
      recentDeliveries: snapshot.deliveries,
    },
    events,
    permissions,
    problems,
  };
}
