import { EXECUTION_STOPPED_ERROR } from "@open-inspect/shared/types/session-api";

/** Whether a completion is the control plane reporting that the prompt was stopped, not that it failed. */
export function isExecutionStoppedFailure(job: { success: boolean; error?: string }): boolean {
  return !job.success && job.error === EXECUTION_STOPPED_ERROR;
}
