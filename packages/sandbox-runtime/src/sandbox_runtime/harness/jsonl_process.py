"""Bounded, full-duplex JSONL transport to one harness process over stdio.

Owns the process from spawn to confirmed containment, the write side, and the
queue of frames awaiting the turn loop. Vendor framing (requests, responses,
host callbacks) belongs to the subclass, which implements ``_read``.

No frame, credential or vendor diagnostic is logged.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import os
import signal
from abc import ABC, abstractmethod
from pathlib import Path
from typing import TYPE_CHECKING, Any, ClassVar

from ..process_output import wait_for_process_exit

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

MAX_FRAME_BYTES = 8 * 1024 * 1024
MAX_NOTIFICATIONS = 4096
# Run as a script, so the small process owner never imports the harness registry.
SUBREAPER_PATH = str(Path(__file__).with_name("subreaper.py"))


class HarnessTransportError(RuntimeError):
    """The pipe failed; delivery of a submitted request may be uncertain."""


class JsonlProcessClient(ABC):
    label: ClassVar[str]
    transport_error: ClassVar[type[HarnessTransportError]] = HarnessTransportError
    max_write_bytes: ClassVar[int] = MAX_FRAME_BYTES

    def __init__(
        self,
        *,
        command: Sequence[str],
        cwd: Path,
        env: Mapping[str, str],
        containment_owner: bool = False,
    ) -> None:
        self._command = tuple(command)
        self._cwd = cwd
        self._env = dict(env)
        self._containment_owner = containment_owner
        self._process: asyncio.subprocess.Process | None = None
        self._spawn: asyncio.Future[asyncio.subprocess.Process] | None = None
        self._late_containment: asyncio.Task[None] | None = None
        self._reader: asyncio.Task[None] | None = None
        self._stderr: asyncio.Task[None] | None = None
        self._handlers: set[asyncio.Task[None]] = set()
        self._pending: dict[str, asyncio.Future[Any]] = {}
        self._notifications: asyncio.Queue[tuple[dict[str, Any], int] | None] = asyncio.Queue(
            MAX_NOTIFICATIONS
        )
        self._queued_bytes = 0
        self._write_lock = asyncio.Lock()
        self._sequence = 0
        self._failure: str | None = None
        self._close_task: asyncio.Task[bool] | None = None

    @property
    def handling_requests(self) -> bool:
        """Whether a host callback from the vendor process is still running."""
        return bool(self._handlers)

    @property
    def running(self) -> bool:
        return self._process is not None and self._process.returncode is None and not self._failure

    async def open(self) -> None:
        if self._spawn is not None:
            raise self.transport_error(f"{self.label} client is already open")
        # The pending spawn belongs to this client, so every close path joins it
        # and contains the process through the same subreaper protocol.
        self._spawn = asyncio.ensure_future(
            asyncio.create_subprocess_exec(
                *self._command,
                cwd=self._cwd,
                env=self._env,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                start_new_session=True,
                limit=MAX_FRAME_BYTES,
            )
        )
        try:
            process = await asyncio.shield(self._spawn)
        except asyncio.CancelledError:
            await self.close()
            raise
        if self._failure:
            # Closed while spawning; close() already contained the process.
            raise self.transport_error(self._failure)
        self._process = process
        self._reader = asyncio.create_task(self._read(), name=f"{self.label.lower()}-jsonl-reader")
        self._stderr = asyncio.create_task(
            self._drain_stderr(), name=f"{self.label.lower()}-stderr-drain"
        )

    async def next_notification(self) -> dict[str, Any]:
        if self._failure and self._notifications.empty():
            raise self.transport_error(self._failure)
        item = await self._notifications.get()
        if item is None:
            raise self.transport_error(self._failure or f"{self.label} transport closed")
        frame, size = item
        self._queued_bytes -= size
        return frame

    def _queue_notification(self, frame: dict[str, Any], size: int, *, max_bytes: int) -> None:
        """Retain a frame for the turn loop. The reader cannot block (responses
        share the pipe), so a stalled consumer fails the transport instead."""
        if self._queued_bytes + size > max_bytes:
            raise ValueError("notification backlog")
        self._notifications.put_nowait((frame, size))
        self._queued_bytes += size

    async def _write(self, frame: dict[str, Any]) -> None:
        encoded = json.dumps(frame, separators=(",", ":")).encode() + b"\n"
        if len(encoded) > self.max_write_bytes:
            raise self.transport_error(f"{self.label} request exceeds frame limit")
        async with self._write_lock:
            process = self._process
            if self._failure or process is None or process.stdin is None:
                raise self.transport_error(self._failure or f"{self.label} transport is not open")
            try:
                process.stdin.write(encoded)
                await process.stdin.drain()
            except (ConnectionError, BrokenPipeError):
                raise self.transport_error(f"{self.label} input pipe closed") from None

    @abstractmethod
    async def _read(self) -> None:
        """Parse the process's output until it ends, then call ``_fail``."""

    async def _drain_stderr(self) -> None:
        assert self._process is not None and self._process.stderr is not None
        # Drain without retention: native diagnostics may contain secrets or
        # model/tool content. We report sanitized protocol-stage failures only.
        while await self._process.stderr.read(8192):
            pass

    def _fail(self, message: str) -> None:
        self._failure = self._failure or message
        for future in self._pending.values():
            if not future.done():
                future.set_exception(self.transport_error(self._failure))
        with contextlib.suppress(asyncio.QueueFull):
            self._notifications.put_nowait(None)

    async def _contain_late_spawn(self, spawn: asyncio.Future[asyncio.subprocess.Process]) -> None:
        try:
            process = await spawn
        except Exception:
            return
        self._process = process
        with contextlib.suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
        try:
            await asyncio.wait_for(wait_for_process_exit(process), 5.0)
        except TimeoutError:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            await wait_for_process_exit(process)

    async def close(self, *, timeout_seconds: float = 5.0) -> bool:
        # A caller's cancellation must not strand the owned process. Concurrent
        # stop paths share one bounded cleanup operation.
        if self._close_task is None or self._close_task.done():
            self._close_task = asyncio.create_task(self._close_owned(timeout_seconds))
        try:
            async with asyncio.timeout(max(0, timeout_seconds)):
                return await asyncio.shield(self._close_task)
        except TimeoutError:
            return False

    async def _close_owned(self, timeout_seconds: float) -> bool:
        deadline = asyncio.get_running_loop().time() + max(0, timeout_seconds)
        self._fail(f"{self.label} transport closed")
        tasks = [
            *self._handlers,
            *([self._reader] if self._reader else []),
        ]
        for task in tasks:
            task.cancel()
        if self._process is None and self._spawn is not None:
            # An unpublished process is not proof that no process exists.
            with contextlib.suppress(Exception):
                self._process = await asyncio.wait_for(
                    asyncio.shield(self._spawn),
                    max(0.001, deadline - asyncio.get_running_loop().time()),
                )
            if not self._spawn.done():
                # Report containment as unconfirmed, but keep ownership: the
                # process is contained whenever the spawn finally completes.
                if self._late_containment is None:
                    self._late_containment = asyncio.create_task(
                        self._contain_late_spawn(self._spawn),
                        name=f"{self.label.lower()}-late-containment",
                    )
                return False
        process = self._process
        stopped = process is None
        if process is not None:
            if process.stdin:
                process.stdin.close()
            if process.returncode is None:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGTERM)
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(
                        wait_for_process_exit(process), max(0, timeout_seconds * 0.85)
                    )
            # A successful subreaper exit already proves containment. Do not
            # signal a no-longer-owned (potentially recycled) group identifier.
            if process.returncode is None or not self._containment_owner:
                with contextlib.suppress(ProcessLookupError):
                    os.killpg(process.pid, signal.SIGKILL)
            try:
                await asyncio.wait_for(
                    wait_for_process_exit(process),
                    max(0.001, deadline - asyncio.get_running_loop().time()),
                )
                stopped = not self._containment_owner or process.returncode == 0
            except TimeoutError:
                stopped = False
        if tasks:
            _done, pending = await asyncio.wait(
                tasks, timeout=max(0, deadline - asyncio.get_running_loop().time())
            )
            # A host callback still executing may have external side effects.
            # Do not claim containment until those callbacks stop too.
            stopped = stopped and not pending
        if self._stderr:
            self._stderr.cancel()
            await asyncio.gather(self._stderr, return_exceptions=True)
        return stopped
