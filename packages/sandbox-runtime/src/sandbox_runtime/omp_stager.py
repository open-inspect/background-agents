"""Supervisor half of the OMP harness: staging only, no resident process.

The bridge spawns OMP later, so ``start()`` only prepares what it will read: a
per-sandbox agent directory outside every repository, the bundled skills under
it (managed skills land in the same tree through ``ManagedSkillsMaterializer``),
the bin scripts, and a credential-free JSON handoff (``OMP_HARNESS_FILE_PATH``).
"""

from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

from .constants import OMP_HARNESS_FILE_PATH
from .harness_stager import BUNDLED_SKILLS_PATH, HarnessHandoff, HarnessStager

if TYPE_CHECKING:
    from .mcp_packages import McpPackageInstaller
    from .runtime_config import OmpStagerConfig


DEFAULT_OMP_CONFIG_DIR_NAME = ".openinspect/omp"


def resolve_omp_config_dir() -> Path:
    """Per-sandbox OMP agent directory, holding its conversation history and skills."""
    return Path.home() / DEFAULT_OMP_CONFIG_DIR_NAME


class OmpHarnessHandoff(HarnessHandoff):
    default_path = Path(OMP_HARNESS_FILE_PATH)


class OmpStager(HarnessStager):
    """``HarnessProcessOwner`` for the OMP harness; ``exit_code()`` is always ``None``."""

    def __init__(
        self,
        config: OmpStagerConfig,
        log: Any,
        *,
        mcp_packages: McpPackageInstaller,
        config_dir: Path | None = None,
        bundled_skills_path: Path = BUNDLED_SKILLS_PATH,
        handoff_path: Path = Path(OMP_HARNESS_FILE_PATH),
    ) -> None:
        super().__init__(
            config,
            log,
            config_dir=config_dir or resolve_omp_config_dir(),
            bundled_skills_path=bundled_skills_path,
            handoff_path=handoff_path,
            mcp_packages=mcp_packages,
            log_prefix="omp",
        )

    def _prepare_config_dir(self) -> None:
        self.config_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        self.config_dir.chmod(0o700)
