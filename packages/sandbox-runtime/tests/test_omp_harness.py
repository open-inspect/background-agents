"""OMP session, prompt and process lifecycle against a scripted ``omp``."""

import asyncio
import json
import os
import sys
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from sandbox_runtime.harness.base import HarnessPrompt, HarnessStartError, PromptLimits
from sandbox_runtime.harness.omp import HISTORY_LOST_MESSAGE, OmpHarness, OmpHarnessConfig
from sandbox_runtime.harness.tools import ToolServerConfig

pytestmark = pytest.mark.asyncio

FAKE_OMP = Path(__file__).parent / "fixtures" / "fake_omp.py"


class Sandbox:
    """One sandbox's state directory; ``harness()`` twice is a restored sandbox."""

    def __init__(self, root: Path) -> None:
        self.root, self.state = root, root / "omp"
        self.state.mkdir()
        self.binary = root / "omp-bin"
        self.binary.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{FAKE_OMP}" "$@"\n')
        self.binary.chmod(0o755)
        self.harnesses: list[OmpHarness] = []

    def harness(self, *, inactivity_timeout_seconds=10.0, environ=None, **config) -> OmpHarness:
        harness = OmpHarness(
            config=OmpHarnessConfig(
                workdir=self.root,
                state_dir=self.state,
                default_model="openai/gpt-6-sol",
                binary=str(self.binary),
                **config,
            ),
            log=MagicMock(),
            limits=PromptLimits(
                inactivity_timeout_seconds=inactivity_timeout_seconds,
                prompt_max_duration_seconds=20,
                prompt_cleanup_timeout_seconds=5,
            ),
            environ=environ or {"PATH": os.environ["PATH"], "OPENAI_API_KEY": "fixture"},
        )
        self.harnesses.append(harness)
        return harness

    @property
    def launches(self) -> list[list[str]]:
        lines = (self.state / "launches.jsonl").read_text().splitlines()
        return [json.loads(line) for line in lines]


@pytest.fixture
async def sandbox(tmp_path):
    sandbox = Sandbox(tmp_path)
    yield sandbox
    for harness in sandbox.harnesses:
        await harness.close()


async def _run(harness, text, **prompt):
    events = []

    async def emit(event):
        events.append(event)

    outcome = await harness.run_prompt(HarnessPrompt(message_id="m", text=text, **prompt), emit)
    return outcome, events


def _text(events):
    return [event["content"] for event in events if event["type"] == "token"][-1]


async def test_prompts_share_one_process_and_session(sandbox):
    harness = sandbox.harness()
    await harness.create_session()
    session_id = harness.session_id
    for text in ("one", "two"):
        outcome, events = await _run(harness, text)
        assert outcome.success
        assert json.loads(_text(events)) == [text, "high", session_id]
        assert outcome.message_cost_usd == 0.25
    assert len(sandbox.launches) == 1


async def test_slash_command_reaches_the_model_as_text(sandbox):
    _, events = await _run(sandbox.harness(), "/exit now")
    assert json.loads(_text(events))[0] == " /exit now"


async def test_model_change_relaunches_on_the_same_session(sandbox):
    harness = sandbox.harness()
    await harness.create_session()
    session_id = harness.session_id
    await _run(harness, "one")
    _, events = await _run(harness, "two", model="openai/gpt-6-luna")
    assert json.loads(_text(events))[2] == session_id
    models = [launch[launch.index("--model") + 1] for launch in sandbox.launches]
    assert models == ["openai/gpt-6-sol", "openai/gpt-6-luna"]


async def test_lost_history_is_reported_when_the_process_is_replaced(sandbox):
    harness = sandbox.harness()
    await _run(harness, "one")
    for saved in (sandbox.state / "sessions").iterdir():
        saved.unlink()
    _, events = await _run(harness, "two", model="openai/gpt-6-luna")
    assert [e["message"] for e in events if e["type"] == "warning"] == [HISTORY_LOST_MESSAGE]
    _, events = await _run(harness, "three")
    assert not [e for e in events if e["type"] == "warning"]


async def test_effort_applies_to_its_prompt_only(sandbox):
    harness = sandbox.harness()
    levels = [
        json.loads(_text((await _run(harness, "x", reasoning_effort=effort))[1]))[1]
        for effort in ("low", None)
    ]
    assert levels == ["low", "high"]


async def test_adjusted_effort_is_a_warning(sandbox):
    outcome, events = await _run(sandbox.harness(), "x", reasoning_effort="max")
    assert outcome.success
    assert [event["message"] for event in events if event["type"] == "warning"] == [
        "OMP does not offer max reasoning for this model and used high instead"
    ]


async def test_restored_sandbox_resumes_only_a_known_session(sandbox):
    first = sandbox.harness()
    await first.create_session()
    await first.close()
    second = sandbox.harness()
    assert await second.resume_session(first.session_id)
    assert second.session_id == first.session_id
    third = sandbox.harness()
    assert not await third.resume_session("missing")
    assert third.session_id is None


async def test_missing_key_is_a_start_failure(sandbox):
    harness = sandbox.harness(environ={"PATH": os.environ["PATH"]})
    with pytest.raises(HarnessStartError, match="OPENAI_API_KEY"):
        await harness.open()


async def test_vendor_failure_is_redacted_and_recoverable(sandbox):
    harness = sandbox.harness()
    outcome, events = await _run(harness, "fail")
    assert not outcome.success
    assert "401" in outcome.error and "sk-abcdefgh12345678" not in outcome.error
    assert [event["type"] for event in events].count("error") == 1
    assert (await _run(harness, "next"))[0].success
    assert len(sandbox.launches) == 1


async def test_lost_process_fails_the_turn_and_resumes(sandbox):
    harness = sandbox.harness()
    await harness.create_session()
    session_id = harness.session_id
    outcome, events = await _run(harness, "die")
    assert not outcome.success
    assert events[-1]["type"] == "step_finish"
    outcome, events = await _run(harness, "next")
    assert outcome.success
    assert json.loads(_text(events))[2] == session_id


async def test_background_work_belongs_to_its_prompt(sandbox):
    outcome, events = await _run(sandbox.harness(), "background")
    assert outcome.success
    tasks = [event["status"] for event in events if event["type"] == "tool_call"]
    assert tasks == ["running", "completed"]
    assert len(sandbox.launches) == 1


async def test_silent_background_work_is_stopped_with_a_warning(sandbox):
    harness = sandbox.harness(inactivity_timeout_seconds=1.0)
    outcome, events = await _run(harness, "silent-background")
    assert outcome.success
    assert any("background work" in e["message"] for e in events if e["type"] == "warning")
    assert (await _run(harness, "next"))[0].success
    assert len(sandbox.launches) == 2


async def test_silent_agent_times_out(sandbox):
    harness = sandbox.harness(inactivity_timeout_seconds=1.0)
    outcome, _ = await _run(harness, "hang")
    assert (outcome.success, outcome.cancelled) == (False, False)
    assert "no output" in outcome.error


async def _abort(harness, text):
    task = asyncio.create_task(_run(harness, text))
    await asyncio.sleep(0.2)
    assert await harness.abort()
    return await task


async def test_abort_keeps_the_process_when_omp_winds_down(sandbox):
    harness = sandbox.harness()
    await harness.create_session()
    outcome, _ = await _abort(harness, "hang")
    assert outcome.cancelled
    assert (await _run(harness, "next"))[0].success
    assert len(sandbox.launches) == 1


@pytest.mark.parametrize("text", ["ignore-abort", "silent-background"])
async def test_abort_replaces_a_process_that_keeps_working(sandbox, monkeypatch, text):
    monkeypatch.setattr("sandbox_runtime.harness.omp.ABORT_SETTLE_TIMEOUT_SECONDS", 0.2)
    harness = sandbox.harness()
    await harness.create_session()
    outcome, _ = await _abort(harness, text)
    assert outcome.cancelled
    assert (await _run(harness, "next"))[0].success
    assert len(sandbox.launches) == 2


async def test_abort_between_prompts_is_not_applied_to_the_next(sandbox):
    harness = sandbox.harness()
    await harness.create_session()
    assert not await harness.abort()
    assert (await _run(harness, "next"))[0].success


async def test_cancelled_turn_leaves_no_process(sandbox):
    harness = sandbox.harness()
    await harness.create_session()
    task = asyncio.create_task(_run(harness, "hang"))
    await asyncio.sleep(0.2)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await task
    assert harness._client is None


async def test_invalid_platform_tool_arguments_are_answered(sandbox, tmp_path):
    tools = ToolServerConfig(
        control_plane_url="http://127.0.0.1:9",
        session_id="s",
        auth_token="fixture",
        repo_manifest_path=tmp_path / "manifest.json",
        has_repository=False,
        slack_notify_enabled=False,
    )
    outcome, events = await _run(sandbox.harness(tools=tools), "tool")
    assert outcome.success
    assert _text(events) == "Invalid OpenInspect tool arguments"
