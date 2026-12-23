"""OMP ``--mode rpc`` framing over the shared JSONL transport.

Protocol v2 splits frames over 1 MiB into ``rpc_chunk`` sequences, reassembled
here. A command is never retried: a timeout after a write can mean it already ran.
"""

from __future__ import annotations

import asyncio
import base64
import binascii
import contextlib
import json
from collections.abc import Awaitable, Callable
from typing import Any

from ..jsonl_process import HarnessTransportError, JsonlProcessClient
from ..tool_results import ToolResult, error_result

MAX_LOGICAL_FRAME_BYTES = 64 * 1024 * 1024
MAX_QUEUED_NOTIFICATION_BYTES = 64 * 1024 * 1024
MAX_HOST_TOOL_CALLS = 64
RPC_TIMEOUT_SECONDS = 30.0
# Startup extracts native libraries on a fresh machine and connects MCP servers.
READY_TIMEOUT_SECONDS = 90.0
# Advertisements and dialogs no consumer of this transport reads.
_IGNORED_FRAMES = frozenset({"available_commands_update", "extension_ui_request"})
HostToolHandler = Callable[[str, dict[str, Any]], Awaitable[ToolResult]]


class OmpTransportError(HarnessTransportError):
    """The pipe failed; delivery of a submitted command may be uncertain."""


class OmpRpcError(RuntimeError):
    """OMP rejected a command. The message is vendor text: redact it before display."""


class FrameAssembler:
    """Reassembles protocol v2 ``rpc_chunk`` sequences into logical frames."""

    def __init__(self) -> None:
        self._chunk: tuple[Any, int, int] | None = None
        self._parts: list[bytes] = []
        self._size = 0

    def accept(self, frame: dict[str, Any]) -> tuple[dict[str, Any], int] | None:
        """The logical frame ``frame`` completes and its size, or ``None`` within a sequence."""
        index, count, length = (frame.get(key) for key in ("index", "count", "byteLength"))
        if (
            type(index) is not int
            or type(count) is not int
            or type(length) is not int
            or not 0 < length <= MAX_LOGICAL_FRAME_BYTES
            or index != len(self._parts)
            or index >= count
        ):
            raise ValueError("chunk sequence")
        identity = (frame.get("chunkId"), count, length)
        if self._chunk is None:
            self._chunk = identity
        elif identity != self._chunk:
            raise ValueError("interleaved chunks")
        try:
            part = base64.b64decode(frame.get("data", ""), validate=True)
        except (binascii.Error, TypeError) as error:
            raise ValueError("chunk data") from error
        self._parts.append(part)
        self._size += len(part)
        if self._size > length:
            raise ValueError("chunk size")
        if index + 1 < count:
            return None
        if self._size != length:
            raise ValueError("chunk size")
        logical = json.loads(b"".join(self._parts))
        self._chunk, self._parts, self._size = None, [], 0
        if not isinstance(logical, dict):
            raise ValueError("frame type")
        return logical, length

    @property
    def pending(self) -> bool:
        return self._chunk is not None


class OmpClient(JsonlProcessClient):
    label = "OMP"
    transport_error = OmpTransportError
    max_write_bytes = MAX_LOGICAL_FRAME_BYTES

    def __init__(self, *, on_tool_call: HostToolHandler | None = None, **process: Any) -> None:
        super().__init__(**process)
        self._on_tool_call = on_tool_call
        self._tool_calls: dict[str, asyncio.Task[None]] = {}
        self._assembler = FrameAssembler()

    async def open(self) -> None:
        """Spawn OMP and wait until it accepts commands on protocol v2."""
        ready: asyncio.Future[Any] = asyncio.get_running_loop().create_future()
        self._pending["ready"] = ready
        try:
            await super().open()
            async with asyncio.timeout(READY_TIMEOUT_SECONDS):
                await ready
        except TimeoutError:
            raise OmpTransportError("OMP did not become ready") from None
        finally:
            self._pending.pop("ready", None)
            if not ready.done():
                ready.cancel()
            elif not ready.cancelled():
                ready.exception()
        await self.request("negotiate_protocol", protocolVersion=2)

    async def request(
        self, command: str, *, timeout_seconds: float = RPC_TIMEOUT_SECONDS, **fields: Any
    ) -> dict[str, Any]:
        """Run one command and return its ``data``."""
        return await self.submit(self.next_id(), command, timeout_seconds=timeout_seconds, **fields)

    def next_id(self) -> str:
        self._sequence += 1
        return f"oi-{self._sequence}"

    async def submit(
        self,
        request_id: str,
        command: str,
        *,
        timeout_seconds: float = RPC_TIMEOUT_SECONDS,
        **fields: Any,
    ) -> dict[str, Any]:
        """``request`` under a caller-chosen id, which a prompt's completion frame repeats."""
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        try:
            async with asyncio.timeout(timeout_seconds):
                await self._write({"id": request_id, "type": command, **fields})
                return await future
        except TimeoutError:
            raise OmpTransportError(
                f"OMP {command} response timed out; outcome uncertain"
            ) from None
        finally:
            self._pending.pop(request_id, None)
            if not future.done():
                future.cancel()
            elif not future.cancelled():
                # Consume a concurrent reader failure when writing itself failed.
                future.exception()

    def discard_notifications(self) -> None:
        """Drop frames that arrived while no prompt was running."""
        while not self._failure and not self._notifications.empty():
            item = self._notifications.get_nowait()
            if item is not None:
                self._queued_bytes -= item[1]

    async def _read(self) -> None:
        assert self._process is not None and self._process.stdout is not None
        try:
            while line := await self._process.stdout.readline():
                frame = json.loads(line)
                if not isinstance(frame, dict):
                    raise ValueError("frame type")
                size = len(line)
                if frame.get("type") == "rpc_chunk":
                    assembled = self._assembler.accept(frame)
                    if assembled is None:
                        continue
                    frame, size = assembled
                elif self._assembler.pending:
                    raise ValueError("interrupted chunks")
                self._accept(frame, size)
            self._fail("OMP exited")
        except asyncio.CancelledError:
            raise
        except Exception:
            self._fail("OMP emitted an invalid or excessive protocol frame")

    def _accept(self, frame: dict[str, Any], size: int) -> None:
        kind = frame.get("type")
        if kind == "ready":
            if (ready := self._pending.get("ready")) and not ready.done():
                ready.set_result(frame)
        elif kind == "response":
            future = self._pending.get(str(frame.get("id")))
            if future is None or future.done():
                return
            if frame.get("success") is True:
                data = frame.get("data")
                future.set_result(data if isinstance(data, dict) else {})
            else:
                future.set_exception(OmpRpcError(str(frame.get("error") or "Command failed")))
        elif kind == "host_tool_call":
            if len(self._handlers) >= MAX_HOST_TOOL_CALLS:
                raise ValueError("host tool call limit")
            call_id = str(frame.get("id"))
            task = asyncio.create_task(self._run_tool(call_id, frame), name="omp-host-tool")
            self._handlers.add(task)
            self._tool_calls[call_id] = task
            task.add_done_callback(self._handlers.discard)
            task.add_done_callback(lambda _task: self._tool_calls.pop(call_id, None))
        elif kind == "host_tool_cancel":
            if call := self._tool_calls.get(str(frame.get("targetId"))):
                call.cancel()
        elif kind not in _IGNORED_FRAMES:
            self._queue_notification(frame, size, max_bytes=MAX_QUEUED_NOTIFICATION_BYTES)

    async def _run_tool(self, call_id: str, frame: dict[str, Any]) -> None:
        arguments = frame.get("arguments")
        try:
            if self._on_tool_call is None or not isinstance(arguments, dict):
                result = error_result("Unknown or unavailable OpenInspect tool")
            else:
                result = await self._on_tool_call(str(frame.get("toolName")), arguments)
        except Exception:
            result = error_result("OpenInspect tool failed")
        with contextlib.suppress(OmpTransportError):
            await self._write(
                {
                    "type": "host_tool_result",
                    "id": call_id,
                    "result": {"content": [{"type": "text", "text": result.text}]},
                    **({"isError": True} if result.is_error else {}),
                }
            )
