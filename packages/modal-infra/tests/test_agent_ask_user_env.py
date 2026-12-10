"""Tests for AGENT_ASK_USER_ENABLED env var passthrough in sandbox creation."""

from unittest.mock import AsyncMock, MagicMock

import pytest

from src.sandbox.manager import SandboxConfig, SandboxManager
from src.sandbox.tunnels import SandboxTunnels, TunnelUrls


def _patch_create(monkeypatch, captured: dict) -> None:
    async def fake_create_aio(*args, **kwargs):
        captured["env"] = kwargs.get("env")

        class FakeSandbox:
            object_id = "obj-123"
            stdout = None

        return FakeSandbox()

    fake_create = MagicMock()
    fake_create.aio = fake_create_aio
    monkeypatch.setattr("src.sandbox.launch.modal.Sandbox.create", fake_create)
    monkeypatch.setattr(
        SandboxTunnels,
        "resolve",
        AsyncMock(return_value=TunnelUrls(None, None, None, None)),
    )


def _config(**overrides) -> SandboxConfig:
    return SandboxConfig(
        clone_host="github.com",
        clone_username="x-access-token",
        repo_owner="acme",
        repo_name="repo",
        control_plane_url="https://cp.example.com",
        sandbox_auth_token="token-123",
        **overrides,
    )


class TestCreateSandboxAgentAskUser:
    """create_sandbox sets AGENT_ASK_USER_ENABLED only when configured on."""

    @pytest.mark.asyncio
    async def test_env_omitted_when_disabled(self, monkeypatch):
        captured: dict = {}
        _patch_create(monkeypatch, captured)

        await SandboxManager().create_sandbox(_config(agent_ask_user_enabled=False))

        assert "AGENT_ASK_USER_ENABLED" not in captured["env"]

    @pytest.mark.asyncio
    async def test_env_set_when_enabled(self, monkeypatch):
        captured: dict = {}
        _patch_create(monkeypatch, captured)

        await SandboxManager().create_sandbox(_config(agent_ask_user_enabled=True))

        assert captured["env"]["AGENT_ASK_USER_ENABLED"] == "true"
