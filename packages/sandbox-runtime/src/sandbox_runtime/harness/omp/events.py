"""Pure projection of one prompt's OMP frames onto bridge events.

A prompt can span several OMP runs: a sub-agent or background command finishes
after the agent yielded and wakes it again. All of them belong to the prompt,
which is over once OMP reports its session settled.

Each sub-agent becomes one ``task`` tool call with its own tool calls and usage
nested under it, as with the other harnesses.
"""

from __future__ import annotations

import math
import re
import time
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Final

from ..diagnostics import clip_diagnostic
from ..tool_results import content_text
from .env import mcp_tool_prefix

if TYPE_CHECKING:
    from collections.abc import Iterable

# Even non-BMP characters expand to at most 12 JSON bytes each. Leave ample
# room for event identity/timestamps below the bridge's one-megabyte limit.
MAX_ASSISTANT_TEXT_CHARS: Final = 64 * 1024
TEXT_UPDATE_INTERVAL_SECONDS: Final = 0.1
TEXT_TRUNCATION_NOTICE: Final = "\n\n[Response exceeds the display limit; remaining text omitted.]"
TURN_FAILED_MESSAGE: Final = "OMP turn failed"
SUBAGENT_STOPPED_MESSAGE: Final = "Sub-agent stopped"
TOOL_STOPPED_MESSAGE: Final = "Tool call stopped"

# Session events the projection reads; OMP writes only these.
FORWARDED_EVENTS: Final = (
    "message_update",
    "message_end",
    "tool_execution_start",
    "tool_execution_end",
    "auto_compaction_end",
    "auto_retry_start",
    "notice",
)

# OMP's name for a tool -> the name the session timeline knows.
_TOOL_NAMES: Final = {"web_search": "websearch"}
_TODO_STATUSES: Final = frozenset({"pending", "in_progress", "completed"})
_EDITED_PATH = re.compile(r"^@@:open\s+(.+?)\s*$", re.MULTILINE)

BridgeEvents = list[dict[str, Any]]
# Tool calls still running: OMP's call id -> its tool and arguments.
PendingCalls = dict[str, tuple[str, dict[str, Any]]]


def _dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _count(value: Any) -> int:
    return value if type(value) is int and value > 0 else 0


def _usd(value: Any) -> float:
    if isinstance(value, bool) or not isinstance(value, int | float):
        return 0.0
    return float(value) if math.isfinite(value) and value > 0 else 0.0


@dataclass
class Usage:
    """Tokens and cost OMP reported. OMP prices every request itself."""

    input: int = 0
    output: int = 0
    reasoning: int = 0
    cache_read: int = 0
    cache_write: int = 0
    cost_usd: float = 0.0
    reported: bool = False

    def add(self, usage: Any) -> bool:
        """Count one response; ``False`` when it used nothing, as a failed request does."""
        if not isinstance(usage, dict) or not _count(usage.get("totalTokens")):
            return False
        self.reported = True
        self.input += _count(usage.get("input"))
        # OMP counts reasoning within output; the bridge reports them apart.
        reasoning = min(_count(usage.get("reasoningTokens")), _count(usage.get("output")))
        self.output += _count(usage.get("output")) - reasoning
        self.reasoning += reasoning
        self.cache_read += _count(usage.get("cacheRead"))
        self.cache_write += _count(usage.get("cacheWrite"))
        self.cost_usd += _usd(_dict(usage.get("cost")).get("total"))
        return True

    def step(self) -> dict[str, Any]:
        if not self.reported:
            return {}
        return {
            "tokens": {
                "input": self.input,
                "output": self.output,
                "reasoning": self.reasoning,
                "cache": {"read": self.cache_read, "write": self.cache_write},
                "total": self.input
                + self.output
                + self.reasoning
                + self.cache_read
                + self.cache_write,
            },
            "cost": self.cost_usd,
        }


class AssistantText:
    """The prompt's visible text so far: bounded, throttled, one part per content block."""

    def __init__(self, message_id: str) -> None:
        self._message_id = message_id
        self._parts: dict[tuple[str, int], str] = {}
        self._sent = ""
        self._sent_at: float | None = None

    def append(self, message: str, block: int, delta: str) -> None:
        key = (message, block)
        # Retention is bounded; ``message_end`` carries the whole block again.
        self._parts[key] = (self._parts.get(key, "") + delta)[: MAX_ASSISTANT_TEXT_CHARS + 1]

    def replace(self, message: str, content: Any) -> None:
        """Adopt a finished message's authoritative content."""
        self.discard(message)
        for index, block in enumerate(content if isinstance(content, list) else ()):
            if _dict(block).get("type") == "text" and (text := str(block.get("text") or "")):
                self._parts[(message, index)] = text[: MAX_ASSISTANT_TEXT_CHARS + 1]

    def discard(self, message: str) -> None:
        self._parts = {key: text for key, text in self._parts.items() if key[0] != message}

    def restart(self) -> None:
        """Begin a new segment after a compaction boundary."""
        self._parts, self._sent = {}, ""

    def event(self, *, force: bool = False) -> BridgeEvents:
        now = time.monotonic()
        if (
            not force
            and self._sent_at is not None
            and now - self._sent_at < TEXT_UPDATE_INTERVAL_SECONDS
        ):
            return []
        text = "\n\n".join(part for part in self._parts.values() if part)
        if len(text) > MAX_ASSISTANT_TEXT_CHARS:
            text = text[:MAX_ASSISTANT_TEXT_CHARS] + TEXT_TRUNCATION_NOTICE
        if not text or text == self._sent:
            return []
        self._sent, self._sent_at = text, now
        return [{"type": "token", "messageId": self._message_id, "content": text}]


@dataclass
class _Subagent:
    id: str
    call_id: str
    args: dict[str, Any]
    model: str
    status: str = "running"
    output: str = ""
    usage: Usage = field(default_factory=Usage)
    pending_calls: PendingCalls = field(default_factory=dict)


class OmpTurnEvents:
    def __init__(
        self,
        message_id: str,
        prompt_id: str,
        model: str,
        *,
        mcp_servers: Iterable[str] = (),
    ) -> None:
        self.message_id, self.model = message_id, model
        # The id of the ``prompt`` command, which its completion frame repeats.
        self._prompt_id = prompt_id
        self._mcp_prefixes = {name: mcp_tool_prefix(name) for name in mcp_servers}
        self._text = AssistantText(message_id)
        self._usage = Usage()
        self._subagents: dict[str, _Subagent] = {}
        self._pending_calls: PendingCalls = {}
        # Whole-prompt cost from OMP's session totals; covers requests that
        # belong to no message, such as compaction.
        self._session_cost_usd = 0.0
        self._failed_message: str | None = None
        # Why the latest run after the first one failed, unless a retry recovered it.
        self._continuation_error: str | None = None
        self._todo_updates = 0
        self._warned: set[str] = set()
        # The first run's result: ``completed``, ``aborted`` or ``error``.
        self.status: str | None = None
        self.error: str | None = None
        self.settled = False

    @property
    def message_cost_usd(self) -> float:
        """Cost of the prompt so far, sub-agents included."""
        observed = self._usage.cost_usd + self._subagent_cost_usd
        return max(observed, self._session_cost_usd)

    @property
    def _subagent_cost_usd(self) -> float:
        return sum(agent.usage.cost_usd for agent in self._subagents.values())

    @property
    def has_background_work(self) -> bool:
        """Whether work continues that interrupting the agent's own run does not stop."""
        return self.status == "completed" or any(
            agent.status == "running" for agent in self._subagents.values()
        )

    def settle_cost(self, session_cost_usd: float) -> None:
        """Adopt what the prompt added to OMP's session total."""
        self._session_cost_usd = max(0.0, session_cost_usd)

    def start(self) -> dict[str, Any]:
        return self._step("step_start")

    def finish(self) -> BridgeEvents:
        """Close whatever is still open; the prompt is over."""
        events = self._text.event(force=True) + self._fail_continuation()
        for call_id, (name, _) in list(self._pending_calls.items()):
            # These two were never reported as running.
            if name not in {"task", "todo"}:
                events += self._tool(_stopped_call(call_id, name))
        for agent in self._subagents.values():
            events += self._stop_calls(agent)
            if agent.status == "running":
                agent.status = "error"
                agent.output = agent.output or SUBAGENT_STOPPED_MESSAGE
                events += [self._subagent_step(agent, "step_finish"), self._task(agent)]
        # Requests outside any message are the prompt's own.
        self._usage.cost_usd = max(
            self._usage.cost_usd, self.message_cost_usd - self._subagent_cost_usd
        )
        return [*events, self._step("step_finish")]

    def warning(self, message: str) -> BridgeEvents:
        """A provider warning, reported once per prompt."""
        message = clip_diagnostic(message)
        if not message or message in self._warned:
            return []
        self._warned.add(message)
        return [{"type": "warning", "scope": "provider", "message": message}]

    def accept(self, frame: dict[str, Any]) -> BridgeEvents:
        kind = frame.get("type")
        if kind == "prompt_result" and frame.get("id") == self._prompt_id:
            return self._result(frame)
        if kind == "session_settled":
            # One can still arrive for work that preceded this prompt.
            self.settled = self.status is not None
            return self._fail_continuation() if self.settled else []
        if kind == "subagent_lifecycle":
            return self._lifecycle(_dict(frame.get("payload")))
        if kind == "subagent_event":
            payload = _dict(frame.get("payload"))
            agent = self._subagents.get(str(payload.get("id")))
            return self._subagent_event(agent, _dict(payload.get("event"))) if agent else []
        if kind == "message_update":
            return self._delta(frame)
        if kind == "message_end":
            return self._message_end(frame)
        if kind in {"tool_execution_start", "tool_execution_end"}:
            return self._tool(frame)
        if kind == "auto_compaction_end":
            if frame.get("aborted") or frame.get("skipped") or frame.get("errorMessage"):
                return []
            events = self._text.event(force=True)
            self._text.restart()
            return [*events, {"type": "context_compacted", "messageId": self.message_id}]
        if kind == "auto_retry_start":
            # The retry answers from the start again.
            if self._failed_message is not None:
                self._text.discard(self._failed_message)
            return self.warning(f"OMP is retrying a failed request: {frame.get('errorMessage')}")
        if kind == "notice" and frame.get("level") in {"warning", "error"}:
            return self.warning(str(frame.get("message") or ""))
        return []

    def _result(self, frame: dict[str, Any]) -> BridgeEvents:
        self.status = str(frame.get("status"))
        self.settled = frame.get("sessionSettled") is True
        events = self._text.event(force=True)
        if self.status == "error":
            message = clip_diagnostic(str(_dict(frame.get("error")).get("message") or ""))
            self.error = message or TURN_FAILED_MESSAGE
            events.append({"type": "error", "error": self.error, "messageId": self.message_id})
        return events

    def _fail_continuation(self) -> BridgeEvents:
        """Fail the turn when a run after its first result ended in an error."""
        if self._continuation_error is None or self.status != "completed":
            return []
        self.status, self.error = "error", self._continuation_error
        return [{"type": "error", "error": self.error, "messageId": self.message_id}]

    def _delta(self, frame: dict[str, Any]) -> BridgeEvents:
        event = _dict(frame.get("assistantMessageEvent"))
        message = str(frame.get("messageId"))
        if event.get("type") == "start":
            self._text.discard(message)
        if event.get("type") != "text_delta":
            return []
        self._text.append(message, _count(event.get("contentIndex")), str(event.get("delta") or ""))
        return self._text.event()

    def _message_end(self, frame: dict[str, Any]) -> BridgeEvents:
        message, message_id = _dict(frame.get("message")), str(frame.get("messageId"))
        if message.get("role") != "assistant":
            return []
        self._failed_message = message_id if message.get("stopReason") == "error" else None
        self._continuation_error = (
            clip_diagnostic(str(message.get("errorMessage") or "")) or TURN_FAILED_MESSAGE
            if self.status is not None and self._failed_message is not None
            else None
        )
        self._text.replace(message_id, message.get("content"))
        events = self._text.event(force=True)
        if self._usage.add(message.get("usage")):
            events.append(self._step("step_finish"))
        return events

    def _tool(self, frame: dict[str, Any]) -> BridgeEvents:
        call_id = str(frame.get("toolCallId"))
        name = frame.get("toolName")
        call = self._tool_call(frame, f"omp:{self.message_id}:{call_id}", self._pending_calls)
        if name == "task" and call["status"] != "error":
            # Reported per sub-agent instead, from their own lifecycles.
            return []
        if name == "todo" and (todos := self._todos(frame)) is not None:
            return todos
        return [call]

    def _todos(self, frame: dict[str, Any]) -> BridgeEvents | None:
        """Project a todo change onto the task list's ``todowrite`` contract."""
        if frame.get("type") != "tool_execution_end":
            return []
        phases = _dict(_dict(frame.get("result")).get("details")).get("phases")
        if frame.get("isError") or not isinstance(phases, list):
            return None
        tasks = [
            _dict(task)
            for phase in phases
            for task in (_dict(phase).get("tasks") or ())
            if _dict(task).get("status") != "abandoned"
        ]
        # Each update is a distinct call: upserts keep a callId's first
        # timeline slot, and the task list shows the latest todowrite.
        self._todo_updates += 1
        return [
            {
                "type": "tool_call",
                "messageId": self.message_id,
                "callId": f"omp:{self.message_id}:todo:{self._todo_updates}",
                "tool": "todowrite",
                "args": {
                    "todos": [
                        {
                            "content": str(task.get("content") or ""),
                            "status": task["status"]
                            if task.get("status") in _TODO_STATUSES
                            else "pending",
                        }
                        for task in tasks
                    ]
                },
                "status": "completed",
                "output": "",
            }
        ]

    def _tool_call(
        self, frame: dict[str, Any], call_id: str, pending: PendingCalls
    ) -> dict[str, Any]:
        native_id, native_name = str(frame.get("toolCallId")), str(frame.get("toolName") or "tool")
        if frame.get("type") == "tool_execution_start":
            args, status, output = _dict(frame.get("args")), "running", ""
            pending[native_id] = (native_name, args)
        else:
            # The end frame does not repeat the arguments.
            _, args = pending.pop(native_id, (native_name, {}))
            status = "error" if frame.get("isError") is True else "completed"
            output = content_text(_dict(frame.get("result")).get("content"))
        # Transport sizing belongs to EventForwarder (event_size.truncate_tool_call).
        return {
            "type": "tool_call",
            "messageId": self.message_id,
            "callId": call_id,
            "tool": self._tool_name(native_name),
            "args": _timeline_args(native_name, args),
            "status": status,
            "output": output,
        }

    def _tool_name(self, name: str) -> str:
        for server, prefix in self._mcp_prefixes.items():
            if name.startswith(prefix):
                return f"mcp__{server}__{name.removeprefix(prefix)}"
        return _TOOL_NAMES.get(name, name)

    def _lifecycle(self, payload: dict[str, Any]) -> BridgeEvents:
        agent_id, status = str(payload.get("id")), payload.get("status")
        agent = self._subagents.get(agent_id)
        if status == "started":
            if agent is None:
                agent = _Subagent(
                    agent_id,
                    call_id=f"omp:{self.message_id}:agent:{agent_id}",
                    args={
                        "description": str(payload.get("description") or agent_id),
                        "task_id": agent_id,
                        "subagent_type": str(payload.get("agent") or "task"),
                    },
                    model=self.model,
                )
                self._subagents[agent_id] = agent
            # A finished sub-agent runs again when it is sent a message.
            agent.status = "running"
            return [self._task(agent), self._subagent_step(agent, "step_start")]
        if agent is None:
            return []
        agent.status = "completed" if status == "completed" else "error"
        if agent.status == "error" and not agent.output:
            agent.output = SUBAGENT_STOPPED_MESSAGE
        return [
            *self._stop_calls(agent),
            self._subagent_step(agent, "step_finish"),
            self._task(agent),
        ]

    def _stop_calls(self, agent: _Subagent) -> BridgeEvents:
        """Close the calls a sub-agent left running when it ended."""
        return [
            event
            for call_id, (name, _) in list(agent.pending_calls.items())
            for event in self._subagent_event(agent, _stopped_call(call_id, name))
        ]

    def _subagent_event(self, agent: _Subagent, event: dict[str, Any]) -> BridgeEvents:
        kind = event.get("type")
        if kind == "message_end":
            message = _dict(event.get("message"))
            if message.get("role") != "assistant":
                return []
            used = agent.usage.add(message.get("usage"))
            if text := content_text(message.get("content")):
                agent.output = text[:MAX_ASSISTANT_TEXT_CHARS]
            elif message.get("stopReason") == "error":
                agent.output = clip_diagnostic(str(message.get("errorMessage") or ""))
            return [self._subagent_step(agent, "step_finish")] if used else []
        if kind in {"tool_execution_start", "tool_execution_end"}:
            call = self._tool_call(
                event, f"{agent.call_id}:{event.get('toolCallId')}", agent.pending_calls
            )
            return [self._nested(agent, call)]
        return []

    def _task(self, agent: _Subagent) -> dict[str, Any]:
        return {
            "type": "tool_call",
            "messageId": self.message_id,
            "callId": agent.call_id,
            "tool": "task",
            "args": agent.args,
            "status": agent.status,
            "output": "" if agent.status == "running" else agent.output,
            "childSessionId": agent.id,
        }

    def _subagent_step(self, agent: _Subagent, kind: str) -> dict[str, Any]:
        event: dict[str, Any] = {
            "type": kind,
            "messageId": self.message_id,
            "stepId": f"{agent.call_id}:step",
            "model": agent.model,
        }
        if kind == "step_finish":
            event |= {
                **agent.usage.step(),
                "messageCostUsd": self.message_cost_usd,
                "reason": agent.status,
            }
        return self._nested(agent, event)

    def _nested(self, agent: _Subagent, event: dict[str, Any]) -> dict[str, Any]:
        event.update(isSubtask=True, taskCallId=agent.call_id, childSessionId=agent.id)
        return event

    def _step(self, kind: str) -> dict[str, Any]:
        event: dict[str, Any] = {
            "type": kind,
            "messageId": self.message_id,
            "stepId": f"omp:{self.message_id}",
            "model": self.model,
        }
        if kind == "step_finish":
            event |= {
                **self._usage.step(),
                "messageCostUsd": self.message_cost_usd,
                "reason": self.status or "unknown",
            }
        return event


def _stopped_call(call_id: str, name: str) -> dict[str, Any]:
    """The end frame of a call that never got one."""
    return {
        "type": "tool_execution_end",
        "toolCallId": call_id,
        "toolName": name,
        "isError": True,
        "result": {"content": [{"type": "text", "text": TOOL_STOPPED_MESSAGE}]},
    }


def _timeline_args(name: str, args: dict[str, Any]) -> dict[str, Any]:
    """Add the argument names the timeline summarizes a tool call by."""
    if name in {"read", "write"} and isinstance(args.get("path"), str):
        return {"filePath": args["path"], **args}
    if name == "edit" and (match := _EDITED_PATH.search(str(args.get("input") or ""))):
        return {"filePath": match[1], **args}
    if name == "glob" and isinstance(args.get("path"), str):
        return {"pattern": args["path"], **args}
    return args


def session_cost_usd(stats: dict[str, Any]) -> float:
    """OMP's running cost of a session, sub-agents included, from ``get_session_stats``."""
    return _usd(stats.get("cost"))
