import { describe, expect, it, vi } from "vitest";
import type { SqlStorage } from "../../sql-storage";
import { QuestionRepository } from "../../question-repository";
import { AskUserHandler } from "./ask-user.handler";

/** A just-enough SQLite stand-in: the session_questions table as an in-memory map. */
function createQuestionRepository() {
  type Row = Record<string, unknown>;
  const rows = new Map<string, Row>();
  const sql = {
    exec(query: string, ...params: unknown[]) {
      let written = 0;
      let result: Row[] = [];
      if (query.includes("INSERT INTO session_questions")) {
        const [id, messageId, text, optionsJson, allowFreeText, createdAt] = params;
        rows.set(id as string, {
          id,
          message_id: messageId,
          text,
          options_json: optionsJson,
          allow_free_text: allowFreeText,
          status: "open",
          answered_by: null,
          answer: null,
          created_at: createdAt,
          answered_at: null,
        });
        written = 1;
      } else if (query.includes("SELECT * FROM session_questions")) {
        const row = rows.get(params[0] as string);
        result = row ? [row] : [];
      } else if (query.includes("DELETE FROM session_questions")) {
        written = rows.delete(params[0] as string) ? 1 : 0;
      } else if (query.includes("SET status = 'expired'")) {
        for (const row of rows.values()) {
          if (row.status === "open" && row.id !== params[0]) {
            row.status = "expired";
            written++;
          }
        }
      } else if (query.includes("SET status = 'answered'")) {
        const [by, answer, at, id] = params;
        const row = rows.get(id as string);
        if (row?.status === "open") {
          Object.assign(row, { status: "answered", answered_by: by, answer, answered_at: at });
          written = 1;
        }
      } else if (query.includes("SET status = 'open'")) {
        const row = rows.get(params[0] as string);
        if (row?.status === "answered") {
          Object.assign(row, { status: "open", answered_by: null, answer: null });
          written = 1;
        }
      }
      return { toArray: () => result, one: () => result[0], rowsWritten: written };
    },
  } as unknown as SqlStorage;
  return new QuestionRepository(sql);
}

function createHandler(post = vi.fn().mockResolvedValue({ ok: true })) {
  const questions = createQuestionRepository();
  let counter = 0;
  const handler = new AskUserHandler(
    { getProcessingMessage: () => ({ id: "msg-1" }) },
    questions,
    post,
    () => `q${++counter}`,
    () => 1_000
  );
  return { handler, questions, post };
}

const ask = (body: unknown) =>
  new Request("http://internal/internal/ask-user", { method: "POST", body: JSON.stringify(body) });

describe("AskUserHandler", () => {
  it("records the question and posts it for the processing message", async () => {
    const { handler, questions, post } = createHandler();

    const response = await handler.handle(ask({ question: "Which table?", options: ["a", "b"] }));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, questionId: "q1" });
    expect(post).toHaveBeenCalledWith("msg-1", {
      questionId: "q1",
      question: "Which table?",
      options: ["a", "b"],
      allowFreeText: true,
    });
    expect(questions.get("q1")).toMatchObject({ status: "open", options: ["a", "b"] });
  });

  it("expires the previous open question when a new one is asked", async () => {
    const { handler, questions } = createHandler();
    await handler.handle(ask({ question: "First?" }));
    await handler.handle(ask({ question: "Second?" }));

    expect(questions.get("q1")?.status).toBe("expired");
    expect(questions.get("q2")?.status).toBe("open");
  });

  it("drops the record and reports why when delivery is refused", async () => {
    const post = vi.fn().mockResolvedValue({ ok: false, reason: "not_slack_session" });
    const { handler, questions } = createHandler(post);

    const response = await handler.handle(ask({ question: "Which?" }));

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({ error: "not_slack_session" });
    expect(questions.get("q1")).toBeNull();
  });

  it.each([
    [{ question: "" }],
    [{ question: "x", options: ["only one"] }],
    [{ question: "x", options: ["1", "2", "3", "4", "5", "6"] }],
    [{ question: "x", options: ["a".repeat(61), "b"] }],
    [{ question: "x", options: [], allowFreeText: false }],
  ])("rejects invalid input %j", async (body) => {
    const { handler, post } = createHandler();
    const response = await handler.handle(ask(body));
    expect(response.status).toBe(400);
    expect(post).not.toHaveBeenCalled();
  });

  it("answers once: the compare-and-set lets only the first answer win", async () => {
    const { questions, handler } = createHandler();
    await handler.handle(ask({ question: "Which?" }));

    expect(questions.answerIfOpen("q1", "p1", "a", 2_000)).toBe(true);
    expect(questions.answerIfOpen("q1", "p2", "b", 2_001)).toBe(false);
    expect(questions.get("q1")).toMatchObject({
      status: "answered",
      answeredBy: "p1",
      answer: "a",
    });
    questions.reopen("q1");
    expect(questions.get("q1")?.status).toBe("open");
  });
});
