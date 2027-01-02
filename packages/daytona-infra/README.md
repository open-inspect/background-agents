# OpenInspect Daytona Base Image

Builds the base image for Open-Inspect sandboxes on Daytona v2.

The control plane calls the Daytona API directly. These scripts only build the image and are not
used at runtime.

## Scripts

- **`src/bootstrap.py`**: builds the named base image, starts a sandbox from it and checks its
  services
- **`src/toolchain.py`**: thin transport for the [shared image bundle](../sandbox-images/README.md)

## Environment

- `DAYTONA_API_KEY` (required): needs the permissions `write:sandboxes`, `delete:sandboxes`,
  `write:images` and `delete:images`
- `DAYTONA_BASE_SNAPSHOT` (required): name prefix of the base image
- `DAYTONA_TARGET`: region in which the image is checked, such as `eu`

## Usage

```bash
cd packages/daytona-infra
uv run --frozen python -m src.bootstrap
```

Run it again whenever `packages/sandbox-runtime` or the sandbox toolchain changes. The script builds
a new image under a unique name and checks a fresh sandbox from it. It never deletes an image that
is in use: only a build that failed under the same name is replaced. The command returns a verified
reference; deployment selects it through the existing provider settings. See the
[shared build workflow](../sandbox-images/README.md) and the
[Daytona provider guide](../../docs/DAYTONA_SANDBOX_PROVIDER.md#base-image).

> **Note**: Terraform builds the image when `sandbox_provider = "daytona"`. The `daytona-infra`
> Terraform module starts a new build whenever source files change. Manual runs are only needed for
> a control plane on a Node host, or for debugging.
