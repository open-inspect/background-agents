"""OMP launch configuration: models, environment, settings overlay and session MCP servers."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Final

from ...durable_files import atomic_write_private
from ...managed_mcp import managed_marker
from ..base import HarnessStartError

if TYPE_CHECKING:
    from pathlib import Path

OMP_VERSION = "19.8.11"
# The image's pinned install, never a /usr/local/bin link: a substrate may
# re-link its own coding agents there at boot (Boat does).
OMP_BINARY: Final = "/opt/openinspect/omp/omp"

MCP_SECRET_ENV_PREFIX: Final = "OI_MCP_"
MCP_REQUEST_TIMEOUT_MS: Final = 120_000
# How long startup waits for MCP servers to connect before the first prompt.
# OMP keeps connecting slower ones in the background.
MCP_STARTUP_TIMEOUT_MS: Final = 20_000

# OMP takes a turn's model from its own settings for helpers and sub-agents.
# Pinning every role to the prompt's model keeps them on the provider, price and
# credential the session chose.
PINNED_MODEL_ROLES: Final = (
    "default",
    "smol",
    "slow",
    "task",
    "plan",
    "vision",
    "tiny",
    "widget",
)

# Credentials OMP prefers over the API key the session selected, and its own
# settings variables, which would override the launch configuration below.
_DROPPED_ENV_NAMES: Final = frozenset(
    {
        "ANTHROPIC_OAUTH_TOKEN",
        "ANTHROPIC_FOUNDRY_API_KEY",
        "CLAUDE_CODE_USE_FOUNDRY",
        "OPENAI_CODEX_OAUTH_TOKEN",
        "XAI_OAUTH_TOKEN",
    }
)
_DROPPED_ENV_PREFIXES: Final = ("OMP_", "PI_", "OTEL_", MCP_SECRET_ENV_PREFIX)


@dataclass(frozen=True)
class OmpProvider:
    id: str
    api_key_env: str
    # Endpoint override variable and its default, for providers OMP lets the
    # environment redirect.
    base_url: tuple[str, str] | None = None


# Session model provider -> OMP provider. Mirrors ``modelFamilies`` of the
# ``omp`` entry in packages/shared/src/harnesses.ts.
PROVIDERS: Final[Mapping[str, OmpProvider]] = {
    "anthropic": OmpProvider(
        "anthropic", "ANTHROPIC_API_KEY", ("ANTHROPIC_BASE_URL", "https://api.anthropic.com")
    ),
    "openai": OmpProvider("openai", "OPENAI_API_KEY"),
    "xai": OmpProvider("xai", "XAI_API_KEY", ("XAI_BASE_URL", "https://api.x.ai/v1")),
    "opencode": OmpProvider("opencode-zen", "OPENCODE_API_KEY"),
    "opencode-go": OmpProvider("opencode-go", "OPENCODE_API_KEY"),
}


@dataclass(frozen=True)
class OmpModel:
    """A session model and how OMP addresses it."""

    session_id: str
    provider: OmpProvider
    model_id: str

    @property
    def selector(self) -> str:
        return f"{self.provider.id}/{self.model_id}"


def resolve_model(model: str) -> OmpModel:
    provider_id, separator, model_id = model.partition("/")
    provider = PROVIDERS.get(provider_id)
    if not separator or not model_id or provider is None:
        raise HarnessStartError(f"Model {model!r} cannot run on the OMP harness")
    return OmpModel(model, provider, model_id)


def thinking_level(reasoning_effort: str) -> str:
    """OMP's name for a session reasoning effort; only ``none`` differs."""
    return "off" if reasoning_effort == "none" else reasoning_effort


def omp_env(
    parent: Mapping[str, str],
    state_dir: Path,
    provider: OmpProvider,
    mcp_secrets: Mapping[str, str],
) -> dict[str, str]:
    # Sandbox helpers need SESSION_CONFIG, just as they do for the other harnesses.
    env = {
        key: value
        for key, value in parent.items()
        if key not in _DROPPED_ENV_NAMES and not key.startswith(_DROPPED_ENV_PREFIXES)
    }
    if provider.base_url is not None:
        # OMP also reads the checkout's ``.env``, where an application may set
        # its own endpoint. The process environment wins, so set it there.
        name, default_url = provider.base_url
        env[name] = env.get(name) or default_url
    env["PI_CODING_AGENT_DIR"] = str(state_dir)
    env["OMP_MCP_STARTUP_TIMEOUT_MS"] = str(MCP_STARTUP_TIMEOUT_MS)
    env.update(mcp_secrets)
    return env


def settings_overlay(model: OmpModel) -> dict[str, Any]:
    """Settings that take precedence over every user and repository OMP setting."""
    return {
        "modelRoles": dict.fromkeys(PINNED_MODEL_ROLES, model.selector),
        # A failing model fails the turn; it never continues on another one.
        "retry": {"modelFallback": False},
        "mcp": {
            # MCP servers come from the session only, as with the other harnesses.
            "enableProjectConfig": False,
            # Shared servers outlive the process that started them.
            "shared": False,
        },
        "advisor": {"enabled": False},
        "memory": {"backend": "off"},
        # Both act between turns, when nothing accounts for what they spend: a
        # warmed prompt cache, and an exiting service waking the agent.
        "providers": {"cacheWarming": "off"},
        "launch": {"ownerNotifications": False},
        "update": {"auto": False},
    }


def launch_arguments(
    *, model: OmpModel, sessions_dir: Path, overlay_path: Path, system_prompt_path: Path | None
) -> tuple[str, ...]:
    arguments = [
        "--mode",
        "rpc",
        "--no-ui",
        "--auto-approve",
        # Extensions, custom tools and hooks would run repository code in the
        # agent process at startup.
        "--no-extensions",
        "--no-title",
        # Auxiliary services stay with the session model's provider.
        "--offline",
        "--session-dir",
        str(sessions_dir),
        "--config",
        str(overlay_path),
        "--model",
        model.selector,
    ]
    if system_prompt_path is not None:
        arguments += ["--append-system-prompt", str(system_prompt_path)]
    return tuple(arguments)


def write_private_json(path: Path, value: Any) -> None:
    atomic_write_private(path, json.dumps(value))


def mcp_configuration(
    servers: tuple[Mapping[str, Any], ...],
) -> tuple[dict[str, Any], dict[str, str]]:
    """Session MCP servers as OMP configuration, and the environment that completes it.

    OMP reads its configuration from disk, so every value that can carry a
    credential is written as a ``${...}`` placeholder and supplied through the
    process environment instead.
    """
    result: dict[str, Any] = {}
    secrets: dict[str, str] = {}

    def placeholder(value: str) -> str:
        # OMP runs a value with this prefix as a shell command.
        if value.startswith("!"):
            raise HarnessStartError("MCP values starting with '!' are not supported by OMP")
        name = f"{MCP_SECRET_ENV_PREFIX}{len(secrets)}"
        secrets[name] = value
        return f"${{{name}}}"

    def placeholders(values: Any) -> dict[str, str]:
        if values is None:
            return {}
        if not isinstance(values, Mapping) or not all(
            isinstance(key, str) and isinstance(value, str) for key, value in values.items()
        ):
            raise HarnessStartError("Invalid MCP environment or headers")
        return {key: placeholder(value) for key, value in values.items()}

    for index, server in enumerate(servers):
        if server.get("enabled") is False:
            continue
        marker = managed_marker(server)
        # OMP has no per-turn personal-client teardown. Never initialize one.
        if marker and marker["auth_mode"] == "user_oauth":
            continue
        name = str(server.get("name") or f"external-{index}")
        if name in result:
            raise HarnessStartError("MCP server names must be unique")
        # An explicit ``enabled`` keeps servers OMP would otherwise replace with
        # a built-in tool (Playwright, for one).
        config: dict[str, Any] = {"enabled": True, "timeout": MCP_REQUEST_TIMEOUT_MS}
        command = server.get("command")
        if server.get("type") == "local" or command:
            if (
                not isinstance(command, list)
                or not command
                or not all(isinstance(part, str) for part in command)
            ):
                raise HarnessStartError("Local MCP server requires a command array")
            config.update(type="stdio", command=command[0], args=command[1:])
            environment = placeholders(server.get("env") or server.get("environment"))
            if environment:
                config["env"] = environment
        else:
            url = server.get("url")
            if not isinstance(url, str) or not url.strip():
                raise HarnessStartError("Remote MCP server requires a URL")
            config.update(type="http", url=placeholder(url))
            headers = placeholders(
                server.get("headers") if marker else server.get("headers") or server.get("env")
            )
            if headers:
                config["headers"] = headers
        result[name] = config
    return result, secrets


def mcp_tool_prefix(server_name: str) -> str:
    """How OMP prefixes a server's tool names; the timeline separates the two with ``__``."""
    sanitized = re.sub(r"[^a-z0-9]+", "_", server_name.lower()).strip("_")
    return f"mcp__{sanitized or 'server'}_"
