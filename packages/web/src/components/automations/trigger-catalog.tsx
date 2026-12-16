import type { AutomationTriggerType } from "@open-inspect/shared/triggers";
import {
  BoltIcon,
  ClockIcon,
  GitHubIcon,
  GlobeIcon,
  PlayIcon,
  SentryIcon,
  SlackIcon,
} from "@/components/ui/icons";

export interface TriggerOption {
  type: AutomationTriggerType;
  label: string;
  description: string;
  comingSoon?: boolean;
}

/** On demand: no automatic trigger; every automation can also be run on demand. */
export const ON_DEMAND_TRIGGER: TriggerOption = {
  type: "manual",
  label: "On demand",
  description: "Run it yourself with Run now",
};

/** Automatic triggers, in the order the Add trigger menu offers them. */
export const AUTOMATIC_TRIGGER_OPTIONS: TriggerOption[] = [
  { type: "schedule", label: "Schedule", description: "Run once or on a recurring schedule" },
  { type: "webhook", label: "Webhook", description: "Trigger via HTTP POST from any system" },
  { type: "github_event", label: "GitHub", description: "Trigger on PR, issue, or CI events" },
  {
    type: "linear_event",
    label: "Linear",
    description: "Trigger on Linear issue events",
    comingSoon: true,
  },
  { type: "slack_event", label: "Slack", description: "Trigger on messages in watched channels" },
  { type: "sentry", label: "Sentry", description: "Trigger on new errors or metric alerts" },
];

const TRIGGER_LABELS: Record<AutomationTriggerType, string> = {
  manual: ON_DEMAND_TRIGGER.label,
  schedule: "Schedule",
  webhook: "Inbound Webhook",
  github_event: "GitHub Event",
  linear_event: "Linear Event",
  slack_event: "Slack Message",
  sentry: "Sentry Alert",
};

/** Display name of a trigger type. */
export function triggerLabel(type: AutomationTriggerType): string {
  return TRIGGER_LABELS[type];
}

export function TriggerTypeIcon({
  type,
  className = "w-4 h-4 shrink-0",
}: {
  type: AutomationTriggerType;
  className?: string;
}) {
  switch (type) {
    case "manual":
      return <PlayIcon className={className} aria-hidden="true" />;
    case "schedule":
      return <ClockIcon className={className} aria-hidden="true" />;
    case "webhook":
      return <GlobeIcon className={className} />;
    case "github_event":
      return <GitHubIcon className={className} />;
    case "slack_event":
      return <SlackIcon className={className} />;
    case "sentry":
      return <SentryIcon className={className} />;
    case "linear_event":
      return <BoltIcon className={className} aria-hidden="true" />;
  }
}
