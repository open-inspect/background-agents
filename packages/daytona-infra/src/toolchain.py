"""Daytona image transport; installation is owned by sandbox-images."""

from __future__ import annotations

from typing import TYPE_CHECKING

from daytona.v2 import Image, ImageBuilder

if TYPE_CHECKING:
    from daytona import DaytonaV2Client
    from sandbox_images.bundle import PackedBundle


def build_base_image(bundle: PackedBundle) -> ImageBuilder:
    plan = bundle.plan
    return (
        ImageBuilder.from_registry(plan["target"]["base"])
        .add_local_dir(str(bundle.directory), "/tmp/openinspect-image")
        .run_commands("bash /tmp/openinspect-image/packages/sandbox-images/install/install.sh")
        .env(plan["runtimeEnv"] | {"SANDBOX_VERSION": plan["runtimeVersion"]})
        .workdir("/workspace")
        .entrypoint("python", "-m", "sandbox_runtime.entrypoint")
    )


def create_base_image(daytona: DaytonaV2Client, bundle: PackedBundle, name: str) -> Image:
    """Start building the named image, and print its log until the build ends."""
    image = daytona.images.build(build_base_image(bundle), name=name)
    daytona.images.follow_build_logs(image.id, on_logs=lambda chunk: print(chunk, end=""))
    return image
