import { z } from "zod";
import type { SqlStorage } from "./sql-storage";

const questionRowSchema = z.object({
  id: z.string(),
  message_id: z.string(),
  text: z.string(),
  options_json: z.string(),
  allow_free_text: z.number(),
  status: z.enum(["open", "answered", "expired"]),
  answered_by: z.string().nullable(),
  answer: z.string().nullable(),
  created_at: z.number(),
  answered_at: z.number().nullable(),
});

export interface SessionQuestion {
  id: string;
  messageId: string;
  text: string;
  options: string[];
  allowFreeText: boolean;
  status: "open" | "answered" | "expired";
  answeredBy: string | null;
  answer: string | null;
}

function toQuestion(row: z.infer<typeof questionRowSchema>): SessionQuestion {
  return {
    id: row.id,
    messageId: row.message_id,
    text: row.text,
    options: z.array(z.string()).parse(JSON.parse(row.options_json)),
    allowFreeText: row.allow_free_text === 1,
    status: row.status,
    answeredBy: row.answered_by,
    answer: row.answer,
  };
}

/** Agent questions posted to the requester. At most one is open at a time. */
export class QuestionRepository {
  constructor(private readonly sql: SqlStorage) {}

  create(data: {
    id: string;
    messageId: string;
    text: string;
    options: string[];
    allowFreeText: boolean;
    now: number;
  }): void {
    this.sql.exec(
      `INSERT INTO session_questions (id, message_id, text, options_json, allow_free_text, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?)`,
      data.id,
      data.messageId,
      data.text,
      JSON.stringify(data.options),
      data.allowFreeText ? 1 : 0,
      data.now
    );
  }

  get(id: string): SessionQuestion | null {
    const row = this.sql.exec(`SELECT * FROM session_questions WHERE id = ?`, id).toArray()[0];
    return row === undefined ? null : toQuestion(questionRowSchema.parse(row));
  }

  delete(id: string): void {
    this.sql.exec(`DELETE FROM session_questions WHERE id = ?`, id);
  }

  /** A newer question replaces any open one. */
  expireOpenExcept(keepId: string): void {
    this.sql.exec(
      `UPDATE session_questions SET status = 'expired' WHERE status = 'open' AND id != ?`,
      keepId
    );
  }

  /** Compare-and-set: true only for the one caller that moves the question from open to answered. */
  answerIfOpen(id: string, answeredBy: string, answer: string, now: number): boolean {
    const result = this.sql.exec(
      `UPDATE session_questions SET status = 'answered', answered_by = ?, answer = ?, answered_at = ?
       WHERE id = ? AND status = 'open'`,
      answeredBy,
      answer,
      now,
      id
    );
    result.toArray();
    return result.rowsWritten === 1;
  }

  /** Undo an answer whose prompt could not be queued, so the person can answer again. */
  reopen(id: string): void {
    this.sql.exec(
      `UPDATE session_questions SET status = 'open', answered_by = NULL, answer = NULL, answered_at = NULL
       WHERE id = ? AND status = 'answered'`,
      id
    );
  }
}
