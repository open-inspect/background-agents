"""Construct an immutable Daytona candidate and verify a fresh sandbox from it."""

from __future__ import annotations

import os
import shutil
import sys
import time
from typing import TYPE_CHECKING

from daytona import Daytona, DaytonaConfig, DaytonaNotFoundError
from daytona.v2 import ConflictError

from .config import load_config
from .toolchain import create_base_image

if TYPE_CHECKING:
    from daytona import DaytonaV2Client
    from daytona.v2 import Image, Sandbox

# Bounds the wait for an image that an earlier, interrupted run is still building.
BUILD_TIMEOUT_SECONDS = 60 * 60
# A new image starts only where it was built until Daytona has uploaded it, which takes minutes.
UPLOAD_TIMEOUT_SECONDS = 15 * 60
UPLOAD_POLL_SECONDS = 10
# Without free capacity Daytona queues a sandbox, by default for up to a day.
VERIFY_START_TIMEOUT_SECONDS = 300
VERIFY_TIMEOUT_SECONDS = 240


def find_base_image(client: DaytonaV2Client, name: str) -> Image | None:
    """Return the image under `name`, or None when it has to be built."""
    try:
        image = client.images.get(name)
    except DaytonaNotFoundError:
        return None
    if image.status != "failed":
        return image
    # A failed build keeps the name, and nothing can have selected it.
    client.images.delete(image.id)
    return None


def start_sandbox(client: DaytonaV2Client, name: str, region: str | None) -> Sandbox:
    """Create a sandbox from the image, as soon as the image can start in `region`."""
    deadline = time.monotonic() + UPLOAD_TIMEOUT_SECONDS
    while True:
        try:
            return client.create(
                name,
                region=region,
                lifecycle_policy={"timeout_seconds": 900, "on_timeout": "delete"},
                create_timeout_seconds=VERIFY_START_TIMEOUT_SECONDS,
                wait_seconds=VERIFY_START_TIMEOUT_SECONDS,
            )
        except ConflictError as error:
            uploading = error.code in ("IMAGE_NOT_READY", "REGION_UNAVAILABLE")
            if not uploading or time.monotonic() >= deadline:
                raise
        print("Waiting until the image can start in the sandbox region", flush=True)
        time.sleep(UPLOAD_POLL_SECONDS)


def main() -> None:
    config = load_config()
    sys.path.insert(0, str(config.repo_root / "packages/sandbox-images/src"))
    from sandbox_images.bundle import pack_bundle
    from sandbox_images.native import write_build_result

    bundle = pack_bundle(config.repo_root, "daytona", config.repo_root / ".cache/sandbox-images")
    try:
        plan = bundle.plan
        name = (
            os.environ.get("OPENINSPECT_IMAGE_CANDIDATE")
            or f"{config.base_snapshot}-{plan['buildHash'][:12]}-{time.time_ns()}"
        )
        client = Daytona(DaytonaConfig(api_key=config.api_key)).v2
        # No delete/recreate of the selected image, even on a failed build.
        image = find_base_image(client, name) or create_base_image(client, bundle, name)
    finally:
        shutil.rmtree(bundle.directory)

    image = client.images.get(image.id, wait="ready", timeout=BUILD_TIMEOUT_SECONDS)
    if image.status != "ready":
        raise RuntimeError(f"Daytona image build ended as {image.status}: {image.error}")

    # Retry a retained build by starting it and checking required services.
    sandbox = start_sandbox(client, name, config.target)
    try:
        # create() also returns a sandbox that is still waiting for capacity.
        if sandbox.state != "started":
            raise RuntimeError(f"Daytona verification sandbox did not start: {sandbox.state}")
        result = sandbox.exec(
            "/opt/openinspect/python/bin/python /app/verify/smoke_test.py verify",
            execution_timeout=VERIFY_TIMEOUT_SECONDS,
        )
        if result.exit_code != 0:
            raise RuntimeError(f"Daytona image verification failed: {result.output}")
        write_build_result(name)
    finally:
        sandbox.delete()


if __name__ == "__main__":
    main()
