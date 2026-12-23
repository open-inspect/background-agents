"""Codex app-server framing over the shared JSONL transport.

No credential frames or vendor error bodies are logged. A request is never
retried: a timeout after a write can mean the operation already executed.
Product policy, authentication and native turn projection belong to the harness.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
from collections.abc import Awaitable, Callable
from typing import Any

from ..jsonl_process import MAX_FRAME_BYTES, HarnessTransportError, JsonlProcessClient

# Aggregate cap on undelivered notification bytes.
MAX_QUEUED_NOTIFICATION_BYTES = 64 * 1024 * 1024
MAX_SERVER_REQUESTS = 64
RPC_TIMEOUT_SECONDS = 30.0
ServerRequestHandler = Callable[[str, dict[str, Any]], Awaitable[dict[str, Any]]]


class CodexTransportError(HarnessTransportError):
    """The pipe failed; delivery of a submitted request may be uncertain."""


class CodexRpcError(RuntimeError):
    """The server explicitly rejected an RPC. The raw body is intentionally omitted."""


class CodexClient(JsonlProcessClient):
    label = "Codex"
    transport_error = CodexTransportError

    def __init__(self, *, on_request: ServerRequestHandler | None = None, **process: Any) -> None:
        super().__init__(**process)
        self._on_request = on_request

    async def request(
        self,
        method: str,
        params: dict[str, Any],
        *,
        timeout_seconds: float = RPC_TIMEOUT_SECONDS,
    ) -> dict[str, Any]:
        self._sequence += 1
        request_id = f"oi-{self._sequence}"
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        try:
            async with asyncio.timeout(timeout_seconds):
                await self._write({"id": request_id, "method": method, "params": params})
                return await future
        except TimeoutError:
            raise CodexTransportError(
                f"Codex {method} response timed out; outcome uncertain"
            ) from None
        finally:
            self._pending.pop(request_id, None)
            if not future.done():
                future.cancel()
            elif not future.cancelled():
                # Consume a concurrent reader failure when writing itself failed.
                future.exception()

    async def notify(self, method: str, params: dict[str, Any]) -> None:
        await self._write({"method": method, "params": params})

    async def _read(self) -> None:
        assert self._process is not None and self._process.stdout is not None
        try:
            while line := await self._process.stdout.readline():
                if len(line) > MAX_FRAME_BYTES:
                    raise ValueError("frame size")
                frame = json.loads(line)
                if not isinstance(frame, dict):
                    raise ValueError("frame type")
                if "method" in frame:
                    if not isinstance(frame["method"], str) or not isinstance(
                        frame.get("params", {}), dict
                    ):
                        raise ValueError("method shape")
                    if "id" in frame:
                        if len(self._handlers) >= MAX_SERVER_REQUESTS:
                            raise ValueError("server request limit")
                        task = asyncio.create_task(
                            self._respond(frame), name="codex-server-request"
                        )
                        self._handlers.add(task)
                        task.add_done_callback(self._handlers.discard)
                    else:
                        self._queue_notification(
                            frame, len(line), max_bytes=MAX_QUEUED_NOTIFICATION_BYTES
                        )
                elif "id" in frame:
                    future = self._pending.get(frame["id"])
                    if future is None or future.done():
                        continue
                    if "error" in frame:
                        future.set_exception(
                            CodexRpcError("Codex rejected the requested operation")
                        )
                    elif isinstance(frame.get("result"), dict):
                        future.set_result(frame["result"])
                    else:
                        raise ValueError("response shape")
                else:
                    raise ValueError("unknown frame")
            self._fail("Codex output pipe closed")
        except asyncio.CancelledError:
            raise
        except Exception:
            self._fail("Codex emitted an invalid or excessive protocol frame")

    async def _respond(self, frame: dict[str, Any]) -> None:
        try:
            if self._on_request is None:
                reply = {"error": {"code": -32601, "message": "Unsupported host request"}}
            else:
                reply = {"result": await self._on_request(frame["method"], frame.get("params", {}))}
        except asyncio.CancelledError:
            return
        except Exception:
            reply = {"error": {"code": -32603, "message": "Host request failed"}}
        with contextlib.suppress(CodexTransportError):
            await self._write({"id": frame["id"], **reply})
