import { getHarnessLabel, type HarnessId } from "@open-inspect/shared/harnesses";
import { getModelDisplayName } from "@open-inspect/shared/models";
import { escapeMrkdwnText } from "@open-inspect/shared/slack";
import { setAssistantThreadStatusBestEffort } from "../activity-status";
import type { ModelSelection } from "../inline-flags";
import type { BackgroundTaskScheduler, Env } from "../types";

const WORKING_MESSAGE_TEXT = "Starting work...";

/** Action id of the Stop button; its `value` is the session id. */
export const STOP_SESSION_ACTION_ID = "stop_session";

const SOLO_THREAD_HINT =
  "You can reply without mentioning me while you are the only person in this thread.";

export function scheduleStartingStatus(
  scheduleBackground: BackgroundTaskScheduler,
  env: Env,
  channel: string,
  threadTs: string,
  traceId?: string
): void {
  scheduleBackground(
    setAssistantThreadStatusBestEffort(env, channel, threadTs, "Starting...", {
      event: "start",
      traceId,
    })
  );
}

/**
 * Describe a session's model and reasoning when they are not the user's App
 * Home defaults. Returns undefined for the common case so the acknowledgement
 * stays bare unless there is something to report.
 */
export function formatSessionDefaultsNotice(launch: {
  sessionDefaults: ModelSelection;
  differsFromUserDefaults: boolean;
}): string | undefined {
  if (!launch.differsFromUserDefaults) return undefined;
  const parts = [getModelDisplayName(launch.sessionDefaults.model)];
  const { reasoningEffort } = launch.sessionDefaults;
  if (reasoningEffort) parts.push(`${reasoningEffort} reasoning`);
  return `Session defaults: ${parts.join(" · ")}`;
}

export type LaunchModelSource = "app-home" | "slack-default" | "system-default" | "request";

export function formatDisabledModelLaunchRefusal(model: string, source: LaunchModelSource): string {
  const name = escapeMrkdwnText(getModelDisplayName(model));
  if (source === "app-home") {
    return `Your App Home model "${name}" is no longer enabled. Choose another model in the Slack app's Home tab, or start your request with \`!model\` and an enabled model.`;
  }
  if (source === "request") {
    return `Your requested model "${name}" is no longer enabled. Start a new request with \`!model\` and an enabled model.`;
  }
  const label = source === "slack-default" ? "Slack default" : "system default";
  return `The ${label} model "${name}" is no longer enabled. Ask an admin to enable it in Settings > Models or update the ${label} model. You can choose another model in the Slack app's Home tab, or start your request with \`!model\` and an enabled model.`;
}

/**
 * Reply to a request whose explicitly chosen model needs a provider that is not
 * connected; no session was created. `connectionMessage` names the provider.
 */
export function formatUnconnectedModelLaunchRefusal(
  connectionMessage: string,
  source: "app-home" | "request"
): string {
  const message = escapeMrkdwnText(connectionMessage);
  if (source === "app-home") {
    return `${message} Choose another model in the Slack app's Home tab, or start your request with \`!model\` and a model from a connected provider.`;
  }
  return `${message} Start a new request with \`!model\` and a model from a connected provider.`;
}

/** Reply to a request whose model the user's harness cannot run; no session was created. */
export function formatHarnessLaunchRefusal(
  compatibilityMessage: string,
  harness: HarnessId
): string {
  const label = getHarnessLabel(harness);
  return `${escapeMrkdwnText(compatibilityMessage)} Start your request with \`!model\` and a model ${label} can run, or change your model or agent harness in the Slack app's Home tab.`;
}

/** Reply to a follow-up whose `!model` the thread's harness cannot run. */
export function formatHarnessModelRefusal(controlPlaneMessage: string): string {
  return `${escapeMrkdwnText(controlPlaneMessage)} A thread keeps the harness its session started on. Reply without \`!model\`, or start a new thread to use that model.`;
}

/** Tell a solo thread that it has more people now, so instructions need a mention again. */
export function formatSoloThreadEndedNotice(botUserId: string): string {
  return `This thread now has multiple people. From now on, mention <@${botUserId}> to send an instruction to this session.`;
}

/** The context lines a launch acknowledgement carries beyond its status. */
export function launchContextLines(options: {
  sessionDefaultsNotice?: string;
  soloThreadHint?: boolean;
}): string[] {
  return [
    options.sessionDefaultsNotice,
    options.soloThreadHint ? SOLO_THREAD_HINT : undefined,
  ].filter((line) => line !== undefined);
}

export interface WorkingMessage {
  /** Also the notification preview and the screen-reader fallback. */
  text: string;
  blocks: Array<Record<string, unknown>>;
}

/**
 * The whole acknowledgement, so `text` and `blocks` cannot drift apart. Slack
 * falls back to `text` wherever Block Kit is not rendered, so anything the
 * blocks say has to be said there too.
 */
export function buildWorkingMessage(
  options: {
    sessionId?: string;
    webAppUrl?: string;
    sessionDefaultsNotice?: string;
    /** The thread is armed as a solo thread, so its owner may reply without a mention. */
    soloThreadHint?: boolean;
    /** The session is running, so the message offers Stop next to View Session. */
    running?: boolean;
  } = {}
): WorkingMessage {
  const contextLines = launchContextLines(options);
  const blocks: Array<Record<string, unknown>> = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: WORKING_MESSAGE_TEXT,
      },
    },
  ];
  // Context lines on the acknowledgement that is already in the thread, so a
  // non-default session or a solo thread is visible without a message of its own.
  for (const line of contextLines) {
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: line }] });
  }
  if (options.sessionId && options.webAppUrl) {
    const elements: Array<Record<string, unknown>> = [
      {
        type: "button",
        text: { type: "plain_text", text: "View Session" },
        url: `${options.webAppUrl}/session/${options.sessionId}`,
        action_id: "view_session",
      },
    ];
    if (options.running) {
      elements.push({
        type: "button",
        text: { type: "plain_text", text: "Stop" },
        style: "danger",
        value: options.sessionId,
        action_id: STOP_SESSION_ACTION_ID,
      });
    }
    blocks.push({ type: "actions", elements });
  }
  return { text: [WORKING_MESSAGE_TEXT, ...contextLines].join("\n"), blocks };
}

function isStopButton(element: unknown): boolean {
  return (
    typeof element === "object" &&
    element !== null &&
    (element as { action_id?: unknown }).action_id === STOP_SESSION_ACTION_ID
  );
}

/** The same blocks without the Stop button, dropping an actions block it leaves empty. */
export function withoutStopButton(
  blocks: Array<Record<string, unknown>>
): Array<Record<string, unknown>> {
  return blocks.flatMap((block) => {
    if (block.type !== "actions" || !Array.isArray(block.elements)) return [block];
    const elements = block.elements.filter((element) => !isStopButton(element));
    return elements.length > 0 ? [{ ...block, elements }] : [];
  });
}

/** The working message after its turn ended without a stop: the same content, no Stop button. */
export function buildSettledWorkingMessage(blocks: Array<Record<string, unknown>>): WorkingMessage {
  return { text: WORKING_MESSAGE_TEXT, blocks: withoutStopButton(blocks) };
}

/**
 * The working message once someone asked to stop. The control plane answers a
 * stop before it knows whether anything was running, so this only says it was
 * requested; the Stop button stays until the turn settles.
 */
export function buildStopRequestedWorkingMessage(
  blocks: Array<Record<string, unknown>>,
  requestedByUserId: string
): WorkingMessage {
  const notice = `:octagonal_sign: Stop requested by <@${requestedByUserId}>`;
  return {
    text: `${WORKING_MESSAGE_TEXT}\n${notice}`,
    blocks: [...blocks, { type: "context", elements: [{ type: "mrkdwn", text: notice }] }],
  };
}

/** Thread reply acknowledging a stop request. */
export function formatStopRequestedNotice(requestedByUserId: string): string {
  return `Stop requested by <@${requestedByUserId}>.`;
}
