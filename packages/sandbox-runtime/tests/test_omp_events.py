"""Projection of OMP frames onto session events."""

from unittest.mock import MagicMock

import pytest

from sandbox_runtime.harness.omp import events
from sandbox_runtime.harness.omp.events import OmpTurnEvents, session_cost_usd


def _turn(**options):
    return OmpTurnEvents("m1", "p1", "openai/gpt-6-sol", **options)


def _usage(cost=0.5, **counts):
    counts = {"input": 10, "output": 5, "reasoningTokens": 2, "cacheRead": 3, **counts}
    return {**counts, "totalTokens": 18, "cost": {"total": cost}}


def _message(message_id, text, *, usage=None, stop_reason="stop"):
    return {
        "type": "message_end",
        "messageId": message_id,
        "message": {
            "role": "assistant",
            "stopReason": stop_reason,
            "content": [{"type": "text", "text": text}],
            "usage": usage or _usage(),
        },
    }


def _delta(message_id, text, index=0):
    event = {"type": "text_delta", "contentIndex": index, "delta": text}
    return {"type": "message_update", "messageId": message_id, "assistantMessageEvent": event}


def _start(call_id, tool, **args):
    return {
        "type": "tool_execution_start",
        "toolCallId": call_id,
        "toolName": tool,
        "args": args,
    }


def _end(call_id, tool, text="", *, error=False, **result):
    return {
        "type": "tool_execution_end",
        "toolCallId": call_id,
        "toolName": tool,
        "isError": error,
        "result": {"content": [{"type": "text", "text": text}], **result},
    }


def _lifecycle(status, agent_id="A"):
    payload = {"id": agent_id, "agent": "task", "description": "Look", "status": status}
    return {"type": "subagent_lifecycle", "payload": payload}


def _nested(event, agent_id="A"):
    return {"type": "subagent_event", "payload": {"id": agent_id, "event": event}}


def test_text_is_cumulative_across_messages(monkeypatch):
    monkeypatch.setattr(events, "time", MagicMock(monotonic=lambda: 1.0))
    turn = _turn()
    assert turn.accept(_delta("a", "Hel"))[0]["content"] == "Hel"
    # Throttled, then sent in full with the finished message.
    assert turn.accept(_delta("a", "lo")) == []
    token, step = turn.accept(_message("a", "Hello"))
    assert (token["type"], token["content"]) == ("token", "Hello")
    assert step["type"] == "step_finish"
    assert turn.accept(_message("b", "again"))[0]["content"] == "Hello\n\nagain"


def test_usage_separates_reasoning_and_accumulates():
    turn = _turn()
    turn.accept(_message("a", "x"))
    step = turn.accept(_message("b", "y"))[-1]
    assert step["tokens"] == {
        "input": 20,
        "output": 6,
        "reasoning": 4,
        "cache": {"read": 6, "write": 0},
        "total": 36,
    }
    assert step["cost"] == step["messageCostUsd"] == turn.message_cost_usd == 1.0


def test_failed_request_without_usage_reports_no_step():
    failed = _message("a", "", usage={"totalTokens": 0}, stop_reason="error")
    assert _turn().accept(failed) == []


def test_retry_discards_the_failed_answer():
    turn = _turn()
    turn.accept(_message("a", "partial", stop_reason="error"))
    warning = turn.accept({"type": "auto_retry_start", "errorMessage": "overloaded"})
    assert warning[0]["type"] == "warning"
    assert turn.accept(_message("b", "full"))[0]["content"] == "full"


def test_session_total_covers_requests_outside_messages():
    turn = _turn()
    turn.accept(_message("a", "x"))
    turn.settle_cost(0.8)
    finish = turn.finish()[-1]
    assert finish["messageCostUsd"] == finish["cost"] == 0.8


def test_tool_call_keeps_its_arguments_and_one_id():
    turn = _turn()
    running = turn.accept(_start("t", "read", path="a.py"))[0]
    done = turn.accept(_end("t", "read", "text"))[0]
    assert running["callId"] == done["callId"]
    assert running["args"] == done["args"] == {"filePath": "a.py", "path": "a.py"}
    assert (running["status"], done["status"], done["output"]) == ("running", "completed", "text")


def test_mcp_tool_is_named_after_its_server():
    turn = _turn(mcp_servers=("My Server",))
    call = turn.accept(_start("t", "mcp__my_server_find"))[0]
    assert call["tool"] == "mcp__My Server__find"


def test_todo_update_becomes_a_task_list():
    turn = _turn()
    assert turn.accept(_start("t", "todo", ops=[])) == []
    tasks = [
        {"content": "one", "status": "completed"},
        {"content": "two", "status": "blocked"},
        {"content": "gone", "status": "abandoned"},
    ]
    call = turn.accept(_end("t", "todo", details={"phases": [{"tasks": tasks}]}))[0]
    assert call["tool"] == "todowrite"
    assert call["args"]["todos"] == [
        {"content": "one", "status": "completed"},
        {"content": "two", "status": "pending"},
    ]


def test_subagent_activity_is_nested_under_one_task_call():
    turn = _turn()
    assert turn.accept(_start("t", "task", tasks=[])) == []
    # The spawning call returns before its sub-agents start.
    assert turn.accept(_end("t", "task", "spawned")) == []
    task, step = turn.accept(_lifecycle("started"))
    assert (task["tool"], task["status"], task["args"]["description"]) == (
        "task",
        "running",
        "Look",
    )
    assert step["type"] == "step_start"
    call = turn.accept(_nested(_start("b", "bash", command="ls")))[0]
    assert (call["isSubtask"], call["taskCallId"]) == (True, task["callId"])
    turn.accept(_nested(_end("b", "bash")))
    turn.accept(_nested(_message("n", "found")))
    finish, done = turn.accept(_lifecycle("completed"))
    assert finish["messageCostUsd"] == turn.message_cost_usd == 0.5
    assert (done["callId"], done["status"], done["output"]) == (
        task["callId"],
        "completed",
        "found",
    )


def test_rejected_task_call_is_reported_itself():
    turn = _turn()
    turn.accept(_start("t", "task", agent="x"))
    call = turn.accept(_end("t", "task", "Missing tasks", error=True))[0]
    assert (call["status"], call["args"], call["output"]) == (
        "error",
        {"agent": "x"},
        "Missing tasks",
    )


def test_finish_closes_running_subagents():
    turn = _turn()
    turn.accept(_lifecycle("started"))
    assert turn.has_background_work
    events = turn.finish()
    assert [e["type"] for e in events] == ["step_finish", "tool_call", "step_finish"]
    assert events[1]["status"] == "error"
    assert not turn.has_background_work


@pytest.mark.parametrize("settled", [True, False])
def test_prompt_settles_with_its_own_result(settled):
    turn = _turn()
    turn.accept({"type": "prompt_result", "id": "other", "sessionSettled": True})
    # Settlement of work that preceded the prompt.
    turn.accept({"type": "session_settled"})
    assert (turn.status, turn.settled) == (None, False)
    turn.accept(
        {"type": "prompt_result", "id": "p1", "status": "completed", "sessionSettled": settled}
    )
    assert turn.settled is settled
    turn.accept({"type": "session_settled"})
    assert turn.settled


def _settle(turn, *frames):
    turn.accept({"type": "prompt_result", "id": "p1", "status": "completed"})
    return [e for f in (*frames, {"type": "session_settled"}) for e in turn.accept(f)]


def test_failed_continuation_fails_the_turn():
    turn = _turn()
    failed = _message("b", "", stop_reason="error")
    failed["message"]["errorMessage"] = "503 sk-abcdefgh12345678"
    assert _settle(turn, failed)[-1]["type"] == "error"
    assert turn.status == "error"
    assert "503" in turn.error and "sk-abcdefgh12345678" not in turn.error


def test_retried_continuation_succeeds():
    turn = _turn()
    _settle(turn, _message("b", "", stop_reason="error"), _message("c", "done"))
    assert (turn.status, turn.error) == ("completed", None)


def test_finish_closes_running_tool_calls_once():
    turn = _turn()
    turn.accept(_start("t", "bash", command="ls"))
    turn.accept(_start("spawn", "task", tasks=[]))
    turn.accept(_start("plan", "todo", ops=[]))
    turn.accept(_start("ended", "read", path="a"))
    turn.accept(_end("ended", "read"))
    turn.accept(_lifecycle("started"))
    turn.accept(_nested(_start("n", "bash", command="pwd")))
    calls = [e for e in turn.finish() if e["type"] == "tool_call"]
    assert [(c["tool"], c["args"], c["status"]) for c in calls[:2]] == [
        ("bash", {"command": "ls"}, "error"),
        ("bash", {"command": "pwd"}, "error"),
    ]
    assert calls[1]["isSubtask"]
    assert [c["tool"] for c in calls[2:]] == ["task"]


def test_failure_is_redacted():
    turn = _turn()
    error = {"message": "401 bad key sk-abcdefgh12345678"}
    frame = {"type": "prompt_result", "id": "p1", "status": "error", "error": error}
    event = turn.accept({**frame, "sessionSettled": True})[-1]
    assert event["type"] == "error"
    assert "sk-abcdefgh12345678" not in event["error"]
    assert "401" in turn.error


@pytest.mark.parametrize("outcome", ["aborted", "skipped", "errorMessage"])
def test_only_a_finished_compaction_is_a_boundary(outcome):
    turn = _turn()
    turn.accept(_message("a", "before"))
    assert turn.accept({"type": "auto_compaction_end", outcome: "yes"}) == []
    assert turn.accept({"type": "auto_compaction_end"})[-1]["type"] == "context_compacted"
    assert turn.accept(_message("b", "after"))[0]["content"] == "after"


def test_warnings_are_reported_once():
    turn = _turn()
    notice = {"type": "notice", "level": "warning", "message": "slow"}
    assert len(turn.accept(notice)) == 1
    assert turn.accept(notice) == []
    assert turn.accept({**notice, "level": "info", "message": "hi"}) == []


@pytest.mark.parametrize("cost", [None, "1", True, float("nan"), float("inf"), -1])
def test_unusable_session_cost_is_zero(cost):
    assert session_cost_usd({"cost": cost}) == 0.0
