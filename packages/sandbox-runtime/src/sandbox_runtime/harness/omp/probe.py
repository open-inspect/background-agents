"""Credential-free installed-image startup and containment probe."""

from __future__ import annotations

import asyncio
import os
import sys
import tempfile
from pathlib import Path

from ..jsonl_process import SUBREAPER_PATH
from .client import OmpClient
from .env import (
    OMP_BINARY,
    launch_arguments,
    omp_env,
    resolve_model,
    settings_overlay,
    write_private_json,
)

# OMP starts only with a model it knows; the probe never sends it a prompt.
PROBE_MODEL = "anthropic/claude-sonnet-5-5"


class ProbeClient(OmpClient):
    # This isolated, credential-free probe has no prompts or secret environment.
    # Preserve bounded diagnostics only here, never in the session transport.
    diagnostics = b""

    async def _drain_stderr(self) -> None:
        assert self._process is not None and self._process.stderr is not None
        while chunk := await self._process.stderr.read(8192):
            self.diagnostics = (self.diagnostics + chunk)[-16384:]


async def probe(binary: str = OMP_BINARY) -> None:
    with tempfile.TemporaryDirectory(prefix="oi-omp-smoke-") as directory:
        root = Path(directory)
        # Kept apart, so OMP does not read its own state as a project.
        state, workdir = root / "state", root / "work"
        state.mkdir()
        workdir.mkdir()
        model = resolve_model(PROBE_MODEL)
        overlay = state / "overlay.yml"
        write_private_json(overlay, settings_overlay(model))
        environment = {
            "PATH": os.environ["PATH"],
            "HOME": directory,
            model.provider.api_key_env: "probe",
        }
        client = ProbeClient(
            command=(
                sys.executable,
                SUBREAPER_PATH,
                binary,
                *launch_arguments(
                    model=model,
                    sessions_dir=state / "sessions",
                    overlay_path=overlay,
                    system_prompt_path=None,
                ),
            ),
            cwd=workdir,
            env=omp_env(environment, state, model.provider, {}),
            containment_owner=True,
        )
        try:
            await client.open()
            await client.request("get_state")
        finally:
            if not await client.close(timeout_seconds=5):
                raise RuntimeError(
                    "OMP image probe did not confirm process containment: "
                    f"owner_exit={client._process.returncode if client._process else None}; "
                    f"{client.diagnostics.decode(errors='replace')}"
                )


if __name__ == "__main__":
    asyncio.run(probe())
