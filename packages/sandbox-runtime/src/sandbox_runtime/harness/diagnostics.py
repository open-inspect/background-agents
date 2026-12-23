"""Safe, short user-facing text from a vendor's free-form diagnostics."""

from __future__ import annotations

import re

# Native diagnostics can embed HTTP bodies; keep user-facing notices short.
MAX_DIAGNOSTIC_CHARS = 500

# Native text is free-form (it can embed vendor HTTP bodies), so credential
# shapes are masked before anything reaches the persisted session timeline.
SECRET_PATTERNS = (
    (re.compile(r"(?i)\b(bearer|basic)\s+[^\s\"',;]+"), r"\1 ***"),
    (
        re.compile(
            r"(?i)\b([\w-]*(?:api[_-]?key|token|secret|password|authorization|cookie)[\w-]*)"
            r"(\"?\s*[:=]\s*\"?)[^\s\"',;}]+"
        ),
        r"\1\2***",
    ),
    (re.compile(r"\beyJ[\w-]+\.[\w-]+\.[\w-]*"), "***"),
    (re.compile(r"\bsk-[\w-]{8,}"), "***"),
    # Opaque credentials of unknown shape: long runs that include a digit.
    (re.compile(r"(?=[A-Za-z0-9_+=-]*[0-9])[A-Za-z0-9_+=-]{32,}"), "***"),
)


def clip_diagnostic(text: str) -> str:
    """Redacted, whitespace-collapsed, and bounded native diagnostic text."""
    # Pre-bounding keeps redaction cheap; masking only shortens the text.
    text = " ".join(text[: 4 * MAX_DIAGNOSTIC_CHARS].split())
    for pattern, replacement in SECRET_PATTERNS:
        text = pattern.sub(replacement, text)
    if len(text) <= MAX_DIAGNOSTIC_CHARS:
        return text
    return text[: MAX_DIAGNOSTIC_CHARS - 1] + "…"
