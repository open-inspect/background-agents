"""OMP (oh-my-pi) harness. The bridge alone owns platform turn settlement.

One ``omp --mode rpc`` process serves the session and stays up between prompts,
so development servers the agent starts keep running. It is replaced when a
prompt changes the model, because OMP binds its helper models at startup, and
whenever a turn ends with work that could not be stopped cooperatively. The
conversation lives in OMP's own session file and is resumed by id.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import sys
import uuid
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Final

from ...memories import memory_path
from ..base import (
    EventSink,
    HarnessId,
    HarnessPrompt,
    HarnessStartError,
    PromptLimits,
    TurnOutcome,
)
from ..diagnostics import clip_diagnostic
from ..jsonl_process import SUBREAPER_PATH
from ..tools import ControlPlaneToolClient, ToolServerConfig
from .client import OmpClient, OmpRpcError, OmpTransportError
from .env import (
    OMP_BINARY,
    OmpModel,
    launch_arguments,
    mcp_configuration,
    omp_env,
    resolve_model,
    settings_overlay,
    thinking_level,
    write_private_json,
)
from .events import FORWARDED_EVENTS, TURN_FAILED_MESSAGE, OmpTurnEvents, session_cost_usd
from .tools import OmpTools

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping
    from pathlib import Path

STOP_TIMEOUT_SECONDS: Final = 5.0
ABORT_TIMEOUT_SECONDS: Final = 1.0
# How long an aborted turn may take to wind down before its process is replaced.
ABORT_SETTLE_TIMEOUT_SECONDS: Final = 5.0
# OMP acknowledges a prompt after preparing its images.
PROMPT_ACK_TIMEOUT_SECONDS: Final = 60.0
CONTAINMENT_FAILED_MESSAGE: Final = "OMP process containment could not be confirmed"
HISTORY_LOST_MESSAGE: Final = (
    "OMP could not restore this conversation and continues without its earlier messages"
)
INTERRUPTED_MESSAGE: Final = "OMP turn interrupted"


class _InactivityTimeout(Exception):
    """OMP sent nothing within the inactivity budget."""


@dataclass(frozen=True)
class OmpHarnessConfig:
    workdir: Path
    state_dir: Path
    default_model: str
    mcp_servers: tuple[Mapping[str, Any], ...] = ()
    tools: ToolServerConfig | None = None
    binary: str = OMP_BINARY


class OmpHarness:
    id = HarnessId.OMP

    def __init__(
        self,
        *,
        config: OmpHarnessConfig,
        log: Any,
        limits: PromptLimits,
        client_factory: Callable[..., OmpClient] = OmpClient,
        environ: Mapping[str, str] | None = None,
    ) -> None:
        self.config, self.log, self.limits = config, log, limits
        self._factory = client_factory
        self._environ = dict(os.environ if environ is None else environ)
        self._client: OmpClient | None = None
        # What the running process was launched for.
        self._model: OmpModel | None = None
        self._mcp_names: tuple[str, ...] = ()
        # OMP's own level for the model, restored when a prompt names none.
        self._default_thinking: str | None = None
        # Whether the session holds a conversation, and whether a replacement
        # process failed to restore it.
        self._has_history = self._history_lost = False
        self._lock = asyncio.Lock()
        # One prompt at a time: the notification stream belongs to the process.
        self._turn_lock = asyncio.Lock()
        self._in_turn = False
        self._abort_requested = asyncio.Event()
        # Set while a stop is in progress, so a concurrent open cannot succeed.
        self._generation = 0
        self.session_id: str | None = None
        self._tool_client = ControlPlaneToolClient(config.tools, log) if config.tools else None
        self._tools = OmpTools(self._tool_client) if self._tool_client else None

    @property
    def _sessions_dir(self) -> Path:
        return self.config.state_dir / "sessions"

    async def open(self) -> None:
        model = self._model or resolve_model(self.config.default_model)
        try:
            await self._open(model)
        except OmpRpcError as error:
            raise HarnessStartError(self._start_failure(error)) from None

    async def _open(self, model: OmpModel) -> OmpClient:
        """The process running ``model``, on this session when there is one."""
        async with self._lock:
            if self._client is not None:
                if self._client.running and self._model == model:
                    return self._client
                if not await self._client.close(timeout_seconds=STOP_TIMEOUT_SECONDS):
                    raise HarnessStartError(CONTAINMENT_FAILED_MESSAGE)
                self._client = None
            if not self._environ.get(model.provider.api_key_env):
                raise HarnessStartError(
                    f"OMP needs {model.provider.api_key_env} to run {model.session_id}"
                )
            client = self._launch(model)
            generation = self._generation
            self._client, self._model = client, model
            try:
                await client.open()
                await client.request(
                    "set_event_filter", events=FORWARDED_EVENTS, messageUpdates="delta"
                )
                await client.request("set_subagent_subscription", level="events")
                if self._tools:
                    await client.request("set_host_tools", tools=self._tools.specs())
                if self.session_id and not await self._adopt(client, self.session_id):
                    # OMP opened an empty session under the same id.
                    if self._has_history:
                        self._history_lost = True
                    self.log.warn("omp.session.history_unavailable")
                state = await client.request("get_state")
                level = state.get("thinkingLevel")
                self._default_thinking = level if isinstance(level, str) else None
                if generation != self._generation:
                    raise HarnessStartError("OMP was stopped while starting")
            except BaseException:
                stopped = await asyncio.shield(client.close(timeout_seconds=STOP_TIMEOUT_SECONDS))
                if stopped and self._client is client:
                    self._client = None
                raise
            return client

    def _launch(self, model: OmpModel) -> OmpClient:
        state_dir = self.config.state_dir
        for directory in (state_dir, self._sessions_dir):
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
            directory.chmod(0o700)
        servers, mcp_secrets = mcp_configuration(self.config.mcp_servers)
        self._mcp_names = tuple(servers)
        write_private_json(state_dir / "mcp.json", {"mcpServers": servers})
        # JSON is YAML; OMP reads overlays as YAML.
        overlay_path = state_dir / "openinspect-overlay.yml"
        write_private_json(overlay_path, settings_overlay(model))
        memory = memory_path(state_dir)
        return self._factory(
            command=(
                sys.executable,
                SUBREAPER_PATH,
                self.config.binary,
                *launch_arguments(
                    model=model,
                    workdir=self.config.workdir,
                    sessions_dir=self._sessions_dir,
                    overlay_path=overlay_path,
                    system_prompt_path=memory if memory.is_file() else None,
                ),
            ),
            # OMP loads the ``.env`` of the directory it starts in, credentials and
            # endpoints included. Started here, it never reads the checkout's.
            cwd=state_dir,
            env=omp_env(self._environ, state_dir, mcp_secrets),
            containment_owner=True,
            on_tool_call=self._tools.call if self._tools else None,
        )

    async def _adopt(self, client: OmpClient, session_id: str) -> bool:
        """Open ``session_id``; ``False`` when OMP had no such conversation and began one."""
        assert self._model is not None
        result = await client.request(
            "open_session",
            sessionDir=str(self._sessions_dir),
            sessionId=session_id,
            # Without a model OMP restores the saved one, or refuses to resume.
            provider=self._model.provider.id,
            modelId=self._model.model_id,
        )
        if result.get("sessionId") != session_id:
            raise OmpRpcError("OMP opened another session")
        return result.get("resumed") is True

    async def resume_session(self, persisted_id: str) -> bool:
        if persisted_id == self.session_id:
            return True
        client = await self._open(self._model or resolve_model(self.config.default_model))
        try:
            resumed = await self._adopt(client, persisted_id)
        except OmpRpcError:
            resumed = False
        if not resumed:
            self.session_id = None
            self.log.warn("omp.session.history_unavailable")
            return False
        self.session_id = persisted_id
        self._has_history = True
        return True

    async def create_session(self) -> None:
        client = await self._open(self._model or resolve_model(self.config.default_model))
        if self.session_id:
            return
        session_id = str(uuid.uuid4())
        await self._adopt(client, session_id)
        self.session_id = session_id

    async def run_prompt(self, prompt: HarnessPrompt, emit: EventSink) -> TurnOutcome:
        # Held through cleanup, so a waiting prompt never touches native state
        # (or stops the process) while another turn is running.
        async with self._turn_lock:
            self._abort_requested.clear()
            self._in_turn = True
            try:
                return await self._run_turn(prompt, emit)
            finally:
                self._in_turn = False

    async def _run_turn(self, prompt: HarnessPrompt, emit: EventSink) -> TurnOutcome:
        duration = (
            prompt.max_duration_seconds
            if prompt.max_duration_seconds is not None
            else self.limits.prompt_max_duration_seconds
        )
        turn: OmpTurnEvents | None = None

        async def failed(message: str) -> TurnOutcome:
            """Contain the process, then report the turn with the cost it is known to have."""
            if not await self.stop_execution(STOP_TIMEOUT_SECONDS):
                message = CONTAINMENT_FAILED_MESSAGE
            if turn is not None:
                for event in turn.finish():
                    await emit(event)
            return TurnOutcome.failed(
                message, message_cost_usd=turn.message_cost_usd if turn else 0.0
            )

        try:
            async with asyncio.timeout(max(0, duration)):
                model = resolve_model(prompt.model or self.config.default_model)
                client = await self._ready_client(model)
                warning = await self._select_thinking(client, prompt.reasoning_effort)
                cost_before = session_cost_usd(await client.request("get_session_stats"))
                client.discard_notifications()
                prompt_id = client.next_id()
                turn = OmpTurnEvents(
                    prompt.message_id, prompt_id, model.session_id, mcp_servers=self._mcp_names
                )
                await emit(turn.start())
                for event in turn.warning(warning) if warning else ():
                    await emit(event)
                if self._history_lost:
                    self._history_lost = False
                    for event in turn.warning(HISTORY_LOST_MESSAGE):
                        await emit(event)
                self._has_history = True
                acknowledgement = await client.submit(
                    prompt_id,
                    "prompt",
                    message=_literal_text(prompt.text),
                    images=[
                        {
                            "type": "image",
                            "data": attachment["content"],
                            "mimeType": attachment["mimeType"],
                        }
                        for attachment in prompt.attachments
                    ],
                    timeout_seconds=PROMPT_ACK_TIMEOUT_SECONDS,
                )
                if acknowledgement.get("agentInvoked") is False:
                    return await failed("OMP did not start a turn for this prompt")
                await self._follow(client, turn, emit)
                # An interrupted session reports itself settled while background
                # sub-agents live on, to wake it later.
                orphaned = self._abort_requested.is_set() and turn.has_background_work
                if turn.settled and not orphaned:
                    stats = await client.request("get_session_stats")
                    turn.settle_cost(session_cost_usd(stats) - cost_before)
                elif not await self.stop_execution(STOP_TIMEOUT_SECONDS):
                    return await failed(CONTAINMENT_FAILED_MESSAGE)
            for event in turn.finish():
                await emit(event)
            return self._outcome(turn)
        except asyncio.CancelledError:
            if not await asyncio.shield(self.stop_execution(STOP_TIMEOUT_SECONDS)):
                self.log.error("omp.turn.cancel_containment_unconfirmed")
            raise
        except _InactivityTimeout:
            timeout_seconds = self.limits.inactivity_timeout_seconds
            self.log.error("omp.turn.inactivity_timeout", timeout_s=timeout_seconds)
            return await failed(f"OMP produced no output for {timeout_seconds:.0f}s.")
        except TimeoutError:
            return await failed("OMP exceeded this prompt's time budget")
        except HarnessStartError as error:
            return await failed(str(error))
        except OmpRpcError as error:
            return await failed(clip_diagnostic(f"OMP rejected the prompt: {error}"))
        except OmpTransportError as error:
            # Transport messages are this module's own, never vendor text.
            return await failed(
                self._start_failure(error)
                if turn is None
                else f"{error}; retry to resume the conversation"
            )
        except Exception:
            # Any other abnormal exit (e.g. the event sink) may leave native work
            # running: contain it before releasing the turn.
            if not await self.stop_execution(STOP_TIMEOUT_SECONDS):
                self.log.error("omp.turn.containment_unconfirmed")
            raise

    async def _ready_client(self, model: OmpModel) -> OmpClient:
        """An idle process running ``model`` on this session."""
        client = await self._open(model)
        if not self.session_id:
            await self.create_session()
        elif not _is_idle(await client.request("get_state")):
            # Nothing may run outside a prompt: replace the process.
            self.log.warn("omp.session.unsettled_between_prompts")
            if not await self.stop_execution(STOP_TIMEOUT_SECONDS):
                raise HarnessStartError(CONTAINMENT_FAILED_MESSAGE)
            client = await self._open(model)
        return client

    async def _select_thinking(self, client: OmpClient, effort: str | None) -> str | None:
        """Apply the prompt's reasoning effort; returns a warning when OMP adjusts it."""
        level = thinking_level(effort) if effort else self._default_thinking
        if level is None:
            return None
        await client.request("set_thinking_level", level=level)
        if not effort:
            return None
        # OMP clamps a level its catalog does not list for the model.
        effective = (await client.request("get_state")).get("thinkingLevel")
        if effective == level or not isinstance(effective, str):
            return None
        return f"OMP does not offer {effort} reasoning for this model and used {effective} instead"

    async def _follow(self, client: OmpClient, turn: OmpTurnEvents, emit: EventSink) -> None:
        """Project frames until the prompt settles, or its remaining work must be stopped."""
        abort_deadline: float | None = None
        while not turn.settled:
            now = asyncio.get_running_loop().time()
            if self._abort_requested.is_set() and abort_deadline is None:
                abort_deadline = now + ABORT_SETTLE_TIMEOUT_SECONDS
            wait_seconds = self.limits.inactivity_timeout_seconds
            if abort_deadline is not None:
                wait_seconds = max(0.0, abort_deadline - now)
            frame = await self._next_frame(
                client, wait_seconds, aborting=abort_deadline is not None
            )
            if frame is not None:
                for event in turn.accept(frame):
                    await emit(event)
                continue
            if self._abort_requested.is_set():
                if abort_deadline is None:
                    # Woken by the abort itself: allow it to wind down.
                    continue
                return
            # A host tool call is legitimate activity.
            if client.handling_requests:
                continue
            if turn.status != "completed":
                raise _InactivityTimeout
            # The agent answered and only background work is left, such as a
            # server started in the foreground. It has had its chance to report.
            for event in turn.warning(
                "OMP's background work was still running without output and was stopped"
            ):
                await emit(event)
            return

    async def _next_frame(
        self, client: OmpClient, wait_seconds: float, *, aborting: bool
    ) -> dict[str, Any] | None:
        """The next frame, or ``None`` on a timeout or a new abort request."""
        frame = asyncio.ensure_future(client.next_notification())
        abort = asyncio.ensure_future(self._abort_requested.wait())
        try:
            await asyncio.wait(
                {frame} if aborting else {frame, abort},
                timeout=wait_seconds,
                return_when=asyncio.FIRST_COMPLETED,
            )
            return frame.result() if frame.done() else None
        finally:
            abort.cancel()
            frame.cancel()

    def _outcome(self, turn: OmpTurnEvents) -> TurnOutcome:
        cost = turn.message_cost_usd
        if self._abort_requested.is_set() or turn.status == "aborted":
            return TurnOutcome(False, INTERRUPTED_MESSAGE, cancelled=True, message_cost_usd=cost)
        if turn.status == "completed":
            return TurnOutcome.ok(message_cost_usd=cost)
        return TurnOutcome.failed(turn.error or TURN_FAILED_MESSAGE, message_cost_usd=cost)

    @staticmethod
    def _start_failure(error: Exception) -> str:
        return clip_diagnostic(f"OMP could not start: {error}")

    async def abort(self) -> bool:
        client = self._client
        if client is None or not self._in_turn:
            return False
        self._abort_requested.set()
        with contextlib.suppress(OmpTransportError, OmpRpcError):
            await client.request("abort", timeout_seconds=ABORT_TIMEOUT_SECONDS)
        # The turn ends within its settle budget even if OMP did not answer.
        return True

    async def stop_execution(self, timeout_seconds: float) -> bool:
        # Never wait for the open lock before containing a process.
        self._generation += 1
        client = self._client
        if client is None:
            return True
        stopped = await client.close(timeout_seconds=timeout_seconds)
        if stopped and self._client is client:
            self._client = None
        return stopped

    async def close(self) -> None:
        if not await self.stop_execution(STOP_TIMEOUT_SECONDS):
            raise RuntimeError(CONTAINMENT_FAILED_MESSAGE)
        if self._tool_client:
            await self._tool_client.aclose()


def _is_idle(state: dict[str, Any]) -> bool:
    return state.get("isSettled") is not False and not state.get("hasPendingAsyncWork")


def _literal_text(text: str) -> str:
    """Prompt text OMP sends to the model as is, not as one of its slash commands."""
    return f" {text}" if text.startswith("/") else text
