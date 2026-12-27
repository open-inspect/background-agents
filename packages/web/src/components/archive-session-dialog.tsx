"use client";

import { ConfirmationDialog } from "@/components/confirmation-dialog";

interface ArchiveSessionDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: () => void;
  /** Prompts waiting to start. Archiving discards them, so the user is told first. */
  queuedPromptCount?: number;
}

export function archiveDialogDescription(queuedPromptCount: number): string {
  const restore = "You can restore archived sessions from Settings > Data Controls.";
  if (queuedPromptCount <= 0) return `Archive this session? ${restore}`;
  const queued =
    queuedPromptCount === 1
      ? "1 queued prompt that has not started"
      : `${queuedPromptCount} queued prompts that have not started`;
  return `Archive this session? Archiving discards ${queued}, and ${
    queuedPromptCount === 1 ? "it" : "they"
  } will not run if the session is restored. ${restore}`;
}

export function ArchiveSessionDialog({
  open,
  onOpenChange,
  onConfirm,
  queuedPromptCount = 0,
}: ArchiveSessionDialogProps) {
  return (
    <ConfirmationDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Archive session"
      description={archiveDialogDescription(queuedPromptCount)}
      actionLabel={queuedPromptCount > 0 ? "Discard and archive" : "Archive"}
      onConfirm={onConfirm}
    />
  );
}
