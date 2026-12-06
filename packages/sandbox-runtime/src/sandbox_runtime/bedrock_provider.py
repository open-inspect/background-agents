"""Amazon Bedrock for OpenCode: credential intake, provider config and model ids.

The control plane injects ``AWS_BEDROCK_REGION`` and, in API-key mode,
``AWS_BEARER_TOKEN_BEDROCK``. Keyless sessions carry only the region and use
the AWS default credential chain. OpenCode stalls at boot when the bearer
variable is in its environment, and a repo's own tools must not see it, so
``consume_environment`` removes both variables from ``os.environ`` once and the
values stay in this module. They reach OpenCode only through its config.

This module never reads, sets or removes a generic ``AWS_*`` variable
(``AWS_REGION``, ``AWS_ACCESS_KEY_ID``, ``AWS_PROFILE`` and so on): repos use
them for their own AWS work and the keyless chain depends on them.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, Final

if TYPE_CHECKING:
    from collections.abc import MutableMapping

BEDROCK_PROVIDER_ID: Final = "amazon-bedrock"
API_KEY_ENV_VAR: Final = "AWS_BEARER_TOKEN_BEDROCK"
REGION_ENV_VAR: Final = "AWS_BEDROCK_REGION"
# Used with ``fullmatch``: ``$`` would also accept a trailing newline.
REGION_RE: Final = re.compile(r"[a-z]{2}(-[a-z]+)+-\d")

# Must match the ``amazon-bedrock`` models of the shared model catalog.
BEDROCK_MODEL_IDS: Final = (
    "global.amazon.ergo-1.0",
    "global.amazon.nova-2-lite-v1:0",
    "amazon.nova-pro-v1:0",
    "amazon.nova-micro-v1:0",
)
# Titles go to a model that is reachable from every region and cheap. Without
# it OpenCode names the session with a model outside the catalog and retries a
# failed title on the main model, possibly at maximum effort.
SMALL_MODEL: Final = f"{BEDROCK_PROVIDER_ID}/global.amazon.nova-2-lite-v1:0"

# Region prefix -> geo profile prefix of an in-region Amazon model id.
_GEO_PROFILES: Final = (("us-", "us."), ("eu-", "eu."), ("ap-", "apac."))
_NO_APAC_PROFILE_PREFIX: Final = "amazon.nova-micro-"


@dataclass(frozen=True)
class BedrockSettings:
    region: str | None
    api_key: str | None


# Module state: the process environment no longer holds these after intake.
_settings: BedrockSettings | None = None


def consume_environment(environ: MutableMapping[str, str], log: Any = None) -> None:
    """Move the Bedrock variables out of ``environ`` into module state.

    Idempotent: a repeat call (a restart in the same process) finds nothing in
    ``environ`` and keeps what the first call stored.
    """
    global _settings
    api_key = (environ.pop(API_KEY_ENV_VAR, None) or "").strip() or None
    region = (environ.pop(REGION_ENV_VAR, None) or "").strip() or None
    if api_key is None and region is None:
        return
    if region is not None and not REGION_RE.fullmatch(region):
        # No Bedrock config at all: without ``settings.region`` OpenCode would
        # take a repo's ``AWS_REGION`` and send the key there. Calls then fail
        # with OpenCode's own missing-provider error. Save-time validation
        # makes this a defence in depth only.
        if log is not None:
            # The message names no credential content.
            log.warn("bedrock.region_ignored", reason="region has an invalid format")
        return
    _settings = BedrockSettings(region=region, api_key=api_key)


def bedrock_settings() -> BedrockSettings | None:
    """The session's Bedrock settings; ``None`` when it has no Bedrock env."""
    return _settings


def reset_for_tests() -> None:
    global _settings
    _settings = None


def regional_model_id(model_id: str, region: str | None) -> str:
    """The model id OpenCode is given for ``model_id`` in ``region``.

    Mirrors ``bedrockInferenceModelId`` in packages/shared/src/model-providers.ts.
    An in-region ``amazon.*`` id (Nova Pro, Nova Micro) exists in only a few
    regions; elsewhere it needs a geo-prefixed inference profile chosen from
    the region: ``us-*`` -> ``us.``, ``eu-*`` -> ``eu.``, ``ap-*`` -> ``apac.``.
    Nova Micro has no ``apac.`` profile. ``us-gov-*``, any other or unknown
    region, and every id not starting with ``amazon.`` keep the id unchanged.
    The catalog and session model id never change; only the id passed to
    OpenCode does.
    """
    if not model_id.startswith("amazon.") or not region or region.startswith("us-gov-"):
        return model_id
    for region_prefix, profile in _GEO_PROFILES:
        if region.startswith(region_prefix):
            if profile == "apac." and model_id.startswith(_NO_APAC_PROFILE_PREFIX):
                return model_id
            return profile + model_id
    return model_id


def opencode_model_id(provider_id: str, model_id: str) -> str:
    """``model_id`` for OpenCode, mapped to the session's region for Bedrock."""
    if provider_id != BEDROCK_PROVIDER_ID or _settings is None:
        return model_id
    return regional_model_id(model_id, _settings.region)


def bedrock_provider_config(settings: BedrockSettings) -> dict[str, Any]:
    """The OpenCode 2 ``providers`` entry.

    Keyless sessions carry no ``apiKey``, so the AWS default credential chain
    applies. ``settings.region`` beats ``AWS_REGION``.
    """
    entry: dict[str, Any] = {}
    if settings.region:
        entry["region"] = settings.region
    if settings.api_key:
        entry["apiKey"] = settings.api_key
    return {"settings": entry}
