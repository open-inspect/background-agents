"use client";

import { useState } from "react";
import {
  GITHUB_APP_FEATURE_LABELS,
  type GitHubPermissionLevel,
} from "@open-inspect/shared/github-app-requirements";
import {
  githubAppConfigurationReportSchema,
  type GitHubAppConfigurationReport,
} from "@open-inspect/shared/types/github-app-configuration";
import { browserApiFetch } from "@/lib/browser-api-fetch";
import { useCurrentUserAuthorization } from "@/hooks/use-current-user-authorization";
import { Button } from "@/components/ui/button";
import {
  IntegrationSettingsMessage,
  IntegrationSettingsSection,
} from "./integration-settings-section";

const CHECK_URL = "/api/integrations/github/app-configuration/check";

const LEVEL_LABELS: Record<GitHubPermissionLevel, string> = {
  read: "Read-only",
  write: "Read & write",
  admin: "Admin",
};

const SUMMARIES: Record<GitHubAppConfigurationReport["status"], string> = {
  ok: "The GitHub App is configured correctly.",
  warnings: "The GitHub App works, but some recommended settings are missing.",
  action_required: "The GitHub App needs changes before everything works.",
  unavailable: "The GitHub App could not be checked.",
};

type Item =
  | (GitHubAppConfigurationReport["events"][number] & { kind: "event" })
  | (GitHubAppConfigurationReport["permissions"][number] & { kind: "permission" });

function describeItem(item: Item): { name: string; state: string } {
  if (item.kind === "event") {
    return {
      name: `${item.label} event`,
      state: item.state === "ok" ? "Subscribed" : "Not subscribed",
    };
  }
  const state =
    item.state === "ok"
      ? `${LEVEL_LABELS[item.actualLevel ?? item.requiredLevel]}`
      : item.state === "missing"
        ? `Not granted (needs ${LEVEL_LABELS[item.requiredLevel]})`
        : `Needs ${LEVEL_LABELS[item.requiredLevel]}, currently ${LEVEL_LABELS[item.actualLevel!]}`;
  return { name: `${item.label} permission`, state };
}

function ExternalLink({ href, children }: { href: string; children: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-accent hover:underline"
    >
      {children}
    </a>
  );
}

function ItemList({ title, items }: { title: string; items: Item[] }) {
  if (items.length === 0) return null;
  return (
    <div className="mb-4">
      <h4 className="mb-2 text-sm font-medium text-foreground">{title}</h4>
      <ul className="space-y-3">
        {items.map((item) => {
          const { name, state } = describeItem(item);
          return (
            <li
              key={`${item.kind}:${item.kind === "event" ? item.event : item.permission}`}
              className="rounded-sm border border-border px-4 py-3 text-sm"
            >
              <p className="font-medium text-foreground">
                {name}: <span className="font-normal">{state}</span>
              </p>
              <ul className="mt-1 list-disc pl-5 text-muted-foreground">
                {item.uses.map((use) => (
                  <li key={use.feature}>
                    <span className="text-foreground">
                      {GITHUB_APP_FEATURE_LABELS[use.feature]}:
                    </span>{" "}
                    {use.effect}
                  </li>
                ))}
              </ul>
              {item.pendingApproval && (
                <p className="mt-2 text-warning">
                  The App already requests this, but the installation owner has not approved the
                  update yet.
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function ReportView({ report }: { report: GitHubAppConfigurationReport }) {
  const items: Item[] = [
    ...report.events.map((event) => ({ ...event, kind: "event" as const })),
    ...report.permissions.map((permission) => ({ ...permission, kind: "permission" as const })),
  ];
  const unmet = items.filter((item) => item.state !== "ok");
  const passing = items.filter((item) => item.state === "ok");
  const pendingApproval = unmet.some((item) => item.pendingApproval);
  const fixUrl = report.app?.permissionsUrl ?? report.app?.settingsUrl ?? null;
  const tone = report.status === "ok" ? "success" : "error";

  return (
    <div aria-live="polite">
      {report.status === "warnings" ? (
        <p className="mb-4 rounded-sm border border-warning/20 bg-warning-muted px-4 py-3 text-sm text-warning">
          {SUMMARIES[report.status]}
        </p>
      ) : (
        <IntegrationSettingsMessage tone={tone} text={SUMMARIES[report.status]} />
      )}

      {report.problems.length > 0 && (
        <ul className="mb-4 space-y-2 text-sm">
          {report.problems.map((problem) => (
            <li
              key={problem.code}
              className={
                problem.severity === "error"
                  ? "text-destructive"
                  : problem.severity === "warning"
                    ? "text-warning"
                    : "text-muted-foreground"
              }
            >
              {problem.message}
            </li>
          ))}
        </ul>
      )}

      <ItemList title="Required" items={unmet.filter((item) => item.severity === "required")} />
      <ItemList
        title="Recommended"
        items={unmet.filter((item) => item.severity === "recommended")}
      />

      {unmet.length > 0 && (
        <p className="mb-4 text-sm text-muted-foreground">
          {fixUrl ? (
            <>
              <ExternalLink href={fixUrl}>
                Open the GitHub App&apos;s Permissions &amp; events page
              </ExternalLink>{" "}
              to subscribe to events and grant permissions.
            </>
          ) : (
            "To fix this, open your App in GitHub (Settings, Developer settings, GitHub Apps) and use its Permissions & events page."
          )}
          {pendingApproval && (
            <>
              {" "}
              Permission changes also need approval from the installation owner
              {report.installation?.settingsUrl && (
                <>
                  {" "}
                  (
                  <ExternalLink href={report.installation.settingsUrl}>
                    review the installation
                  </ExternalLink>
                  )
                </>
              )}
              .
            </>
          )}
        </p>
      )}

      {passing.length > 0 && (
        <details className="mb-4 text-sm">
          <summary className="cursor-pointer text-muted-foreground">
            {passing.length} {passing.length === 1 ? "check" : "checks"} passed
          </summary>
          <ul className="mt-2 list-disc pl-5 text-muted-foreground">
            {passing.map((item) => {
              const { name, state } = describeItem(item);
              return (
                <li key={`${item.kind}:${item.kind === "event" ? item.event : item.permission}`}>
                  {name}: {state}
                </li>
              );
            })}
          </ul>
        </details>
      )}

      <p className="text-xs text-muted-foreground">
        {report.app?.name && <>App {report.app.name}. </>}
        {report.installation && (
          <>
            Installation {report.installation.id}
            {report.installation.accountLogin ? ` on ${report.installation.accountLogin}` : ""}
            {report.installation.repositorySelection
              ? `, ${report.installation.repositorySelection} repositories`
              : ""}
            .{" "}
          </>
        )}
        {report.comparedAgainst === "app" && report.status !== "unavailable" && (
          <>Compared against the App&apos;s own settings. </>
        )}
        Checked {new Date(report.checkedAt).toLocaleString()}.
      </p>
    </div>
  );
}

/**
 * Asks the control plane to read the deployment's GitHub App back from GitHub and lists the events
 * and permissions it is missing, with what stops working without each.
 */
export function GitHubAppConfigurationCheck() {
  const { hasPermission } = useCurrentUserAuthorization();
  const canManage = hasPermission("integrations.manage");
  const [checking, setChecking] = useState(false);
  const [report, setReport] = useState<GitHubAppConfigurationReport | null>(null);
  const [error, setError] = useState("");

  const runCheck = async () => {
    setChecking(true);
    setError("");
    try {
      const response = await browserApiFetch(CHECK_URL, { method: "POST" });
      const body: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const message = (body as { error?: unknown } | null)?.error;
        setError(
          typeof message === "string" ? message : "The GitHub App configuration check failed."
        );
        return;
      }
      const parsed = githubAppConfigurationReportSchema.safeParse(body);
      if (!parsed.success) {
        setError("The control plane returned a report this page could not read.");
        return;
      }
      setReport(parsed.data);
    } catch {
      setError("The GitHub App configuration check failed.");
    } finally {
      setChecking(false);
    }
  };

  return (
    <IntegrationSettingsSection
      title="App configuration"
      description="Check that the GitHub App is subscribed to the events and granted the permissions that the features you use need."
    >
      <div className="mb-4 flex items-center gap-3">
        <Button onClick={runCheck} disabled={!canManage || checking}>
          {checking ? "Checking…" : "Check GitHub App configuration"}
        </Button>
        {!canManage && (
          <span className="text-xs text-muted-foreground">
            Managing integrations is required to run this check.
          </span>
        )}
      </div>
      {error && <IntegrationSettingsMessage tone="error" text={error} />}
      {report && <ReportView report={report} />}
    </IntegrationSettingsSection>
  );
}
