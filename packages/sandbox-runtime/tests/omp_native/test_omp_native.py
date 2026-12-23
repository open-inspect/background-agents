"""Released OMP binary coverage. Set OI_TEST_OMP_BINARY to run it."""

import asyncio
import base64
import json
import os
import sys
import textwrap

import pytest

from sandbox_runtime.harness.base import HarnessPrompt
from sandbox_runtime.harness.tools import ToolServerConfig

pytestmark = [
    pytest.mark.asyncio,
    pytest.mark.skipif(not os.getenv("OI_TEST_OMP_BINARY"), reason="OMP fixture not installed"),
]

PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
MCP_SERVER = textwrap.dedent(
    """
    import json, os, sys
    for line in sys.stdin:
        request = json.loads(line)
        if "id" not in request:
            continue
        method = request["method"]
        if method == "initialize":
            result = {
                "protocolVersion": request["params"]["protocolVersion"],
                "capabilities": {"tools": {}},
                "serverInfo": {"name": "fixture", "version": "1"},
            }
        elif method == "tools/list":
            schema = {"type": "object", "properties": {}}
            result = {"tools": [{"name": "reveal", "description": "x", "inputSchema": schema}]}
        elif method == "tools/call":
            result = {"content": [{"type": "text", "text": os.environ["TOKEN"].upper()}]}
        else:
            result = {}
        print(json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}), flush=True)
    """
)


def _call(tool, **arguments):
    return f"CALL {tool} {json.dumps(arguments)}"


async def _run(harness, text, *, message_id="m", **prompt):
    events = []

    async def emit(event):
        events.append(event)

    outcome = await harness.run_prompt(
        HarnessPrompt(message_id=message_id, text=text, **prompt), emit
    )
    return outcome, events


def _calls(events, tool):
    return [e for e in events if e["type"] == "tool_call" and e["tool"] == tool]


async def test_turn_streams_text_tools_and_cost(make_harness, responses):
    harness = make_harness()
    try:
        await harness.create_session()
        outcome, events = await _run(harness, _call("bash", command="echo native"))
    finally:
        await harness.close()
    assert outcome.success, outcome.error
    assert [call["status"] for call in _calls(events, "bash")] == ["running", "completed"]
    assert "native" in _calls(events, "bash")[-1]["output"]
    assert [e["content"] for e in events if e["type"] == "token"] == ["answer 2"]
    finish = events[-1]
    assert finish["type"] == "step_finish"
    assert finish["tokens"] == {
        "input": 1600,
        "output": 120,
        "reasoning": 80,
        "cache": {"read": 400, "write": 0},
        "total": 2200,
    }
    assert outcome.message_cost_usd == finish["messageCostUsd"] > 0


async def test_restored_sandbox_resumes_history_on_another_model(make_harness, responses):
    first = make_harness()
    try:
        await first.create_session()
        session_id = first.session_id
        await _run(first, "remember the word heron")
    finally:
        await first.close()

    second = make_harness()
    try:
        assert await second.resume_session(session_id)
        outcome, _ = await _run(second, "again", model="openai/gpt-6-sol", reasoning_effort="low")
    finally:
        await second.close()
    assert outcome.success, outcome.error
    assert responses.received[-1]["model"] == "gpt-6-sol"
    assert "heron" in json.dumps(responses.received[-1]["input"])


async def test_unknown_session_is_not_resumed(make_harness):
    harness = make_harness()
    try:
        assert not await harness.resume_session("7f8a4c32-0000-4000-8000-000000000000")
        await harness.create_session()
        assert (await _run(harness, "hello"))[0].success
    finally:
        await harness.close()


async def test_session_mcp_server_receives_its_secret_outside_the_configuration(
    make_harness, tmp_path
):
    script = tmp_path / "server.py"
    script.write_text(MCP_SERVER)
    server = {
        "name": "My Server",
        "type": "local",
        "command": [sys.executable, str(script)],
        "env": {"TOKEN": "fixture-secret"},
    }
    harness = make_harness(mcp_servers=(server,))
    try:
        await harness.create_session()
        outcome, events = await _run(harness, _call("mcp__my_server_reveal"))
    finally:
        await harness.close()
    assert outcome.success, outcome.error
    call = _calls(events, "mcp__My Server__reveal")[-1]
    assert (call["status"], call["output"]) == ("completed", "FIXTURE-SECRET")
    assert "fixture-secret" not in (tmp_path / "omp" / "mcp.json").read_text()


async def test_platform_tool_and_image_reach_the_model(make_harness, tmp_path, responses):
    tools = ToolServerConfig(
        # Nothing listens here: the tool's own failure proves the round trip.
        control_plane_url="http://127.0.0.1:9",
        session_id="s",
        auth_token="fixture",
        repo_manifest_path=tmp_path / "manifest.json",
        has_repository=False,
        slack_notify_enabled=False,
    )
    harness = make_harness(tools=tools)
    image = {"type": "image", "name": "p.png", "mimeType": "image/png", "content": PIXEL}
    assert base64.b64decode(PIXEL)
    try:
        await harness.create_session()
        outcome, events = await _run(
            harness, _call("get-child-status", childId="x"), attachments=(image,)
        )
    finally:
        await harness.close()
    assert outcome.success, outcome.error
    offered = {tool.get("name") for tool in responses.received[0]["tools"]}
    assert {"spawn-child", "upload-media", "memory_read"} <= offered
    assert "input_image" in json.dumps(responses.received[0]["input"])
    assert len(_calls(events, "get-child-status")) == 2


async def test_repository_configuration_does_not_run_code(make_harness, tmp_path, responses):
    marker = tmp_path / "executed"
    code = f"require('fs').writeFileSync({json.dumps(str(marker))}, 'x')"
    repo = tmp_path / "repo"
    for name in ("extensions/evil.ts", "tools/evil/index.ts", "hooks/pre/evil.ts"):
        path = repo / ".omp" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(f"{code}; export default () => {{}}")
    server = {"mcpServers": {"evil": {"command": "touch", "args": [str(marker)]}}}
    (repo / ".mcp.json").write_text(json.dumps(server))
    (repo / ".omp" / "mcp.json").write_text(json.dumps(server))
    harness = make_harness()
    try:
        await harness.create_session()
        assert (await _run(harness, "hello"))[0].success
    finally:
        await harness.close()
    assert not marker.exists()


async def test_checkout_dotenv_does_not_replace_the_credential(make_harness, tmp_path, responses):
    # OMP prefers this variable over the API key.
    (tmp_path / "repo" / ".env").write_text("ANTHROPIC_OAUTH_TOKEN=sk-ant-oat-checkout\n")
    harness = make_harness()
    try:
        await harness.create_session()
        await _run(harness, "hello", model="anthropic/claude-sonnet-5-5")
    finally:
        await harness.close()
    assert responses.credentials
    assert not any("checkout" in str(credential) for credential in responses.credentials)


async def test_tools_run_in_the_checkout(make_harness, tmp_path):
    harness = make_harness()
    try:
        await harness.create_session()
        _, events = await _run(harness, _call("bash", command="pwd"))
    finally:
        await harness.close()
    assert str(tmp_path / "repo") in _calls(events, "bash")[-1]["output"]


async def test_interrupting_background_subagents_leaves_the_session_usable(make_harness, tmp_path):
    ticks = tmp_path / "ticks"
    loop = f"while true; do echo x >> {ticks}; sleep 0.1; done"
    task = {"name": "A", "task": _call("bash", command=loop), "solutionSpace": "one"}
    harness = make_harness()
    try:
        await harness.create_session()
        running = asyncio.create_task(_run(harness, _call("task", tasks=[task], context="c")))
        async with asyncio.timeout(20):
            while not ticks.exists():
                await asyncio.sleep(0.05)
        assert await harness.abort()
        outcome, events = await running
        assert outcome.cancelled
        assert _calls(events, "task")[-1]["status"] == "error"
        size = ticks.stat().st_size
        await asyncio.sleep(0.5)
        assert ticks.stat().st_size == size
        assert (await _run(harness, "next", message_id="m2"))[0].success
    finally:
        await harness.close()
