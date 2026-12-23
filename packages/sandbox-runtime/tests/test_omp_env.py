"""OMP launch configuration: models, environment, settings and MCP servers."""

import json
from pathlib import Path

import pytest

from sandbox_runtime.harness.base import HarnessStartError
from sandbox_runtime.harness.omp.env import (
    launch_arguments,
    mcp_configuration,
    mcp_tool_prefix,
    omp_env,
    resolve_model,
    settings_overlay,
    thinking_level,
)


@pytest.mark.parametrize(
    ("model", "selector", "api_key_env"),
    [
        ("anthropic/claude-sonnet-5-5", "anthropic/claude-sonnet-5-5", "ANTHROPIC_API_KEY"),
        ("openai/gpt-6-sol", "openai/gpt-6-sol", "OPENAI_API_KEY"),
        ("xai/grok-4.7", "xai/grok-4.7", "XAI_API_KEY"),
        ("opencode/kimi-k3", "opencode-zen/kimi-k3", "OPENCODE_API_KEY"),
        ("opencode-go/glm-5.4", "opencode-go/glm-5.4", "OPENCODE_API_KEY"),
    ],
)
def test_model_resolves_to_omp_provider(model, selector, api_key_env):
    resolved = resolve_model(model)
    assert (resolved.selector, resolved.session_id) == (selector, model)
    assert resolved.provider.api_key_env == api_key_env


@pytest.mark.parametrize("model", ["gpt-6-sol", "deepseek/deepseek-chat", "openai/", "noop/noop"])
def test_unsupported_model_is_refused(model):
    with pytest.raises(HarnessStartError):
        resolve_model(model)


def test_only_none_effort_is_renamed():
    assert [thinking_level(level) for level in ("none", "low", "max")] == ["off", "low", "max"]


def test_environment_drops_omp_controls_and_keeps_sandbox_variables(tmp_path):
    parent = {
        "PATH": "/bin",
        "SESSION_CONFIG": "{}",
        "ANTHROPIC_API_KEY": "key",
        "ANTHROPIC_OAUTH_TOKEN": "oauth",
        "OMP_PROFILE": "x",
        "PI_CONFIG": "x",
        "OTEL_EXPORTER": "x",
        "OI_MCP_0": "stale",
    }
    provider = resolve_model("anthropic/claude-sonnet-5-5").provider
    env = omp_env(parent, tmp_path, provider, {"OI_MCP_0": "current"})
    assert env["PI_CODING_AGENT_DIR"] == str(tmp_path)
    assert env["OI_MCP_0"] == "current"
    # Pinned, because OMP would otherwise read it from the checkout's .env.
    assert env["ANTHROPIC_BASE_URL"] == "https://api.anthropic.com"
    assert {"PATH", "SESSION_CONFIG", "ANTHROPIC_API_KEY"} <= env.keys()
    assert not {"ANTHROPIC_OAUTH_TOKEN", "OMP_PROFILE", "PI_CONFIG", "OTEL_EXPORTER"} & env.keys()


def test_configured_endpoint_is_kept(tmp_path):
    provider = resolve_model("anthropic/claude-sonnet-5-5").provider
    env = omp_env({"ANTHROPIC_BASE_URL": "https://proxy.example"}, tmp_path, provider, {})
    assert env["ANTHROPIC_BASE_URL"] == "https://proxy.example"


def test_settings_pin_every_role_to_the_session_model():
    overlay = settings_overlay(resolve_model("opencode/kimi-k3"))
    assert set(overlay["modelRoles"].values()) == {"opencode-zen/kimi-k3"}
    assert {"default", "smol", "slow", "task"} <= overlay["modelRoles"].keys()
    assert overlay["retry"]["modelFallback"] is False
    assert overlay["mcp"]["enableProjectConfig"] is False


@pytest.mark.parametrize("memory", [None, Path("/state/oi-memory.md")])
def test_launch_arguments(memory):
    arguments = launch_arguments(
        model=resolve_model("openai/gpt-6-sol"),
        sessions_dir=Path("/state/sessions"),
        overlay_path=Path("/state/overlay.yml"),
        system_prompt_path=memory,
    )
    assert arguments[:2] == ("--mode", "rpc")
    assert "--no-extensions" in arguments
    assert arguments[arguments.index("--model") + 1] == "openai/gpt-6-sol"
    assert ("--append-system-prompt" in arguments) is (memory is not None)


def test_mcp_credentials_are_placeholders():
    config, secrets = mcp_configuration(
        (
            {"name": "local", "type": "local", "command": ["run", "it"], "env": {"TOKEN": "s1"}},
            {"name": "remote", "url": "https://mcp.example?k=s2", "headers": {"A": "s3"}},
            {"name": "off", "enabled": False, "command": ["no"]},
        )
    )
    assert set(config) == {"local", "remote"}
    assert (config["local"]["command"], config["local"]["args"]) == ("run", ["it"])
    assert config["local"]["env"] == {"TOKEN": "${OI_MCP_0}"}
    assert config["remote"]["url"] == "${OI_MCP_1}"
    assert config["remote"]["headers"] == {"A": "${OI_MCP_2}"}
    assert secrets == {"OI_MCP_0": "s1", "OI_MCP_1": "https://mcp.example?k=s2", "OI_MCP_2": "s3"}
    assert not any(secret in json.dumps(config) for secret in secrets.values())


@pytest.mark.parametrize(
    "servers",
    [
        # OMP would run this value as a shell command.
        ({"name": "a", "url": "https://x", "headers": {"A": "!whoami"}},),
        ({"name": "a", "url": "https://x"}, {"name": "a", "url": "https://y"}),
        ({"name": "a", "type": "local", "command": "run it"},),
        ({"name": "a", "url": " "},),
        ({"name": "a", "url": "https://x", "headers": {"A": 1}},),
    ],
)
def test_invalid_mcp_servers_are_refused(servers):
    with pytest.raises(HarnessStartError):
        mcp_configuration(servers)


def test_mcp_tool_prefix_matches_omp_naming():
    assert mcp_tool_prefix("My Server-2") == "mcp__my_server_2_"
