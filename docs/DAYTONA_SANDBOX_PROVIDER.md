# Daytona Sandbox Provider

Open-Inspect can run its sandboxes on [Daytona](https://www.daytona.com). The control plane calls
the Daytona v2 REST API directly, so there is no separate service to deploy. Only the base image is
built ahead of time, by Terraform or by hand.

> **Already running on Daytona?** Older releases of Open-Inspect used Daytona v0. Read
> [Upgrade from Daytona v0](#upgrade-from-daytona-v0) before you update such a deployment.

## When to Use It

Use `sandbox_provider = "daytona"` when you want sandboxes that stop when a session is idle and
continue with the same files on the next prompt.

Daytona v2 is available on Daytona Cloud only. A self-hosted Daytona or a custom API URL is not
supported.

## Required Configuration

Create an API key in the [Daytona dashboard](https://app.daytona.com/dashboard/keys) with these
permissions. The permissions of a key cannot be changed later.

| Permission         | Used for                                                     |
| ------------------ | ------------------------------------------------------------ |
| `write:sandboxes`  | Create, start and stop sandboxes, and create preview URLs    |
| `delete:sandboxes` | Delete build sandboxes, and sandboxes that could not be used |
| `write:images`     | Build the base image and capture prebuilt images             |
| `delete:images`    | Delete prebuilt images that a newer one has replaced         |

Terraform builds the base image, so set these values in
`terraform/environments/production/terraform.tfvars`:

```hcl
sandbox_provider      = "daytona"
daytona_api_key       = "dtn_..."
daytona_base_snapshot = "open-inspect" # name prefix of the base image to build

# Optional
# daytona_target = "eu" # region for new sandboxes; empty = your account's default region
```

The Cloudflare deploy configures the control plane, so set the same values in its `deploy.env` (see
[GETTING_STARTED.md](./GETTING_STARTED.md#configure-deployenv)):

```bash
SANDBOX_PROVIDER=daytona
DAYTONA_API_KEY=dtn_...
DAYTONA_BASE_SNAPSHOT=open-inspect
# DAYTONA_TARGET=eu
# DAYTONA_PREBUILDS_ENABLED=true   # see "Prebuilt Images" below
```

For a deployment through GitHub Actions, set the same names as repository variables and
`DAYTONA_API_KEY` as a secret. A control plane on a Node host reads the same names from its
environment. There, `DAYTONA_BASE_SNAPSHOT` is the full name of the base image, as the
[manual build](#manual-build) prints it.

| Setting                              | Default         | Meaning                                                                                                             |
| ------------------------------------ | --------------- | ------------------------------------------------------------------------------------------------------------------- |
| `DAYTONA_API_KEY`                    | required        | API key. It also derives the code-server and desktop passwords                                                      |
| `DAYTONA_BASE_SNAPSHOT`              | required        | Base image: a name prefix for Terraform and the deploy, the full name on a Node host                                |
| `DAYTONA_TARGET`                     | account default | Region for new sandboxes, such as `us` or `eu`                                                                      |
| `DAYTONA_PREBUILDS_ENABLED`          | `false`         | Admits new [prebuilt images](./IMAGE_PREBUILD.md#daytona-prebuilds)                                                 |
| `DAYTONA_AUTO_STOP_INTERVAL_MINUTES` | `120`           | Daytona's own [idle stop](#stop-and-resume); `0` turns it off. Not set by the deploy                                |
| `DAYTONA_API_URL`                    | unset           | Leave it unset. Every address but `https://api.daytona.com` is refused, see [the upgrade](#upgrade-from-daytona-v0) |

Model credentials are not tied to the sandbox provider. Connect each provider you use under
**Settings > Model Providers**; see [SECRETS.md](./SECRETS.md).

## Base Image

Sandboxes start from an image that holds the Open-Inspect runtime and the agent toolchain. It is
built from the shared image bundle
([`packages/sandbox-images`](../packages/sandbox-images/README.md)) by
[`packages/daytona-infra`](../packages/daytona-infra/README.md), which then starts a sandbox from
the image and checks its services before it reports success.

### Terraform-Managed Build

`terraform apply` builds the image as `<prefix>-<16 hex characters>`. The suffix is a hash of the
runtime, the image package and the builder, so a change to any of them builds a new image under a
new name. The control plane moves to it on the next deploy, which first checks that the image is
`ready`.

Earlier base images stay until you
[delete them](../packages/sandbox-images/README.md#managed-base-snapshot-retention). Use a different
prefix for each deployment that shares a Daytona project.

### Manual Build

```bash
cd packages/daytona-infra
export DAYTONA_API_KEY=dtn_...
export DAYTONA_BASE_SNAPSHOT=open-inspect
uv run --frozen python -m src.bootstrap
```

The command prints `{"reference": "<image name>"}`. Set that name as `DAYTONA_BASE_SNAPSHOT` on the
control plane.

## Runtime Behavior

For each session, the control plane creates a persistent sandbox from the base image, or from the
[prebuilt image](#prebuilt-images) of its repository or environment. The image starts the runtime,
which clones the repositories and connects back to the control plane.

- **Labels.** Every sandbox carries `openinspect_framework=open-inspect` and
  `openinspect_session_id`, so you can find it in the Daytona dashboard.
- **CPU and memory** come from **Settings > Sandbox**. Without a request, a sandbox reserves 2 GiB
  of memory. The values are what Daytona reserves, not a limit: a sandbox can use more, and Daytona
  bills what it uses above the reservation.
- **Access URLs.** code-server, the terminal, the desktop and your tunnel ports open through Daytona
  preview URLs that carry their own access token. Treat such a URL like a password.
- **Secrets.** Daytona reserves environment variable names that start with `DAYTONA_` or `RLP_` and
  refuses a sandbox that sets one. Open-Inspect leaves such secrets out and logs
  `daytona.reserved_env_dropped`. `DAYTONA_API_URL`, `DAYTONA_OTEL_ENDPOINT` and
  `DAYTONA_DOCKER_START` are allowed.

## Stop and Resume

The control plane stops the sandbox of an idle session after the shared inactivity timeout (10
minutes by default). The stop counts only once Daytona reports the sandbox as `stopped`, with its
disk saved. The next prompt starts the same sandbox with its files.

Two limits of Daytona apply on top:

- **24 hours per run.** This is what every Daytona plan allows. The control plane saves the session
  and stops the sandbox before that, and the next prompt starts a new run.
- **Idle stop.** Daytona itself stops a sandbox after 120 minutes without a request to it, which
  ends sandboxes that the control plane lost track of. The agent's own work does not count as a
  request. If your sessions keep working for longer than that, raise
  `DAYTONA_AUTO_STOP_INTERVAL_MINUTES`, or set it to `0` and rely on the 24 hours.

A stopped sandbox costs no CPU or memory, but its disk stays billed until the sandbox is deleted.
Neither Daytona v2 nor Open-Inspect deletes stopped sandboxes by itself. To list them, oldest first:

```bash
curl -sS -G https://api.daytona.com/sandboxes/search \
  -H "Authorization: Bearer $DAYTONA_API_KEY" \
  --data-urlencode 'labels={"openinspect_framework":"open-inspect"}' \
  -d status=stopped -d order=asc -d limit=200 |
  jq -r '.sandboxes[] | [.id, .stopped_at, .labels.openinspect_session_id] | @tsv'
```

Delete one with `curl -X DELETE https://api.daytona.com/sandboxes/<id>` and the same header. This
also deletes its uncommitted files. Its session is held on the next prompt, and **Discard and start
fresh** continues it in a new sandbox.

## When Daytona Has No Free Capacity

Daytona queues a sandbox that it cannot place yet. Open-Inspect waits for up to three minutes, both
for a new sandbox and for a resume. After that it takes the request back, so that nothing starts
later and costs money, and the session shows that Daytona had no free capacity. A resumed sandbox
keeps its files, and the next prompt tries again.

`LIMIT_EXCEEDED` is different: your organization has reached one of its
[limits](https://www.daytona.com/docs/limits). Open-Inspect does not retry it. Stop or delete
sandboxes, or raise the limit.

## Prebuilt Images

Daytona supports [prebuilt images](./IMAGE_PREBUILD.md) for repositories and environments once an
operator turns on `DAYTONA_PREBUILDS_ENABLED`. See
[Daytona prebuilds](./IMAGE_PREBUILD.md#daytona-prebuilds) for how a build works and for its
runbook.

Daytona keeps an image as long as a sandbox created from it exists, even a stopped one. A replaced
prebuilt image therefore stays until the last session that started from it is gone. Maintenance
tries again every 30 minutes.

## Upgrade from Daytona v0

Older releases of Open-Inspect used Daytona v0, where new Daytona accounts can create only GPU
sandboxes. Open-Inspect now uses Daytona v2 and nothing else. Your Daytona account, organization and
API key work on both.

**If you run your own Daytona or use a custom API URL, do not upgrade.** Daytona v2 is available on
Daytona Cloud only. Stay on the release that you have, or choose another sandbox provider.

Sandboxes, snapshots and prebuilt images do not move to v2. This is what happens to them:

| On Daytona v0 when you upgrade | What happens                                                                                                                                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A running sandbox              | It reconnects, and its session goes on. Once it is idle it can no longer be saved, so the session is held and says why. Daytona stops the sandbox after its own idle timeout, two hours by default    |
| A stopped sandbox              | Its session is held on the next prompt and says that the sandbox is on Daytona v0. **Discard and start fresh** continues the session in a new sandbox with a fresh checkout. The old files stay on v0 |
| A prebuilt image               | New sessions start from the base image at first. If prebuilds are on, the scheduler builds the image again on v2 within about 30 minutes                                                              |
| The base snapshot              | It is not used any more. Terraform builds a base image on v2                                                                                                                                          |

Daytona can [import](https://www.daytona.com/docs/v0/upgrade-to-v2#import-sandboxes) a v0 sandbox
into v2, but Open-Inspect does not continue a session in such a copy.

### Before You Upgrade

1. Ask everyone to push their work or open a pull request. Work that exists only in a v0 sandbox
   does not move.
2. Check that your API key has the four [permissions](#required-configuration) above. Earlier
   instructions did not ask for `delete:sandboxes`. If it is missing, create a new key.
3. Remove the settings that are gone, in `terraform.tfvars`, `deploy.env`, GitHub Actions or the
   environment of a Node host:

   | Removed                                                                | Use instead                                                                                           |
   | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
   | `daytona_api_url`, `DAYTONA_API_URL`                                   | Nothing. As long as an old address is set, Terraform, the deploy and the Node host stop with an error |
   | `daytona_base_snapshot_memory_gib`, `DAYTONA_BASE_SNAPSHOT_MEMORY_GIB` | If you had raised it, set the memory under **Settings > Sandbox**                                     |
   | `DAYTONA_TOOLBOX_API_URL`                                              | Nothing                                                                                               |
   | `DAYTONA_AUTO_ARCHIVE_INTERVAL_MINUTES`                                | Nothing. v2 has no archive, see [Stop and Resume](#stop-and-resume)                                   |

   `DAYTONA_BASE_SNAPSHOT` keeps its name and its value as a prefix. On a Node host, it must become
   the name of the new base image.

### Upgrade

1. Build the base image on v2: run `terraform apply`, or the [manual build](#manual-build) for a
   Node host. The running deployment is not affected and keeps using v0.
2. Deploy the control plane. New sandboxes are created on v2 from now on.
3. Start a session and check that it answers.

To go back, deploy the release that you had, with its old settings. This works as long as you have
not deleted the v0 snapshots. That release cannot reach sandboxes on v2, so push the work of
sessions that ran there first.

### Delete What Is Left on v0

Daytona keeps billing v0 sandboxes and snapshots until you delete them. Wait until the new
deployment works and nobody needs files from an old sandbox. To get files out, start the sandbox in
the [Daytona v0 dashboard](https://app.daytona.io), open its terminal and push.

These commands list what Open-Inspect created. Set `PREFIX` to your `DAYTONA_BASE_SNAPSHOT` prefix,
and check the lists before you delete anything: deployments that share a Daytona organization are
not told apart.

```bash
V0=https://app.daytona.io/api
AUTH="Authorization: Bearer $DAYTONA_API_KEY"
PREFIX=open-inspect

# Session and build sandboxes
CURSOR=
while
  LIST=$(curl -fsS -G "$V0/sandbox?limit=200" -H "$AUTH" --data-urlencode "cursor=$CURSOR" \
    --data-urlencode 'labels={"openinspect_framework":"open-inspect"}')
  jq -r '.items[] | [.id, .state, .name] | @tsv' <<< "$LIST"
  CURSOR=$(jq -r '.nextCursor // empty' <<< "$LIST")
  [ -n "$CURSOR" ]
do :; done | tee v0-sandboxes.tsv

# Base snapshots and prebuilt images
PAGES=$(curl -fsS "$V0/snapshots?limit=200" -H "$AUTH" | jq .totalPages)
for PAGE in $(seq 1 "$PAGES"); do curl -fsS "$V0/snapshots?limit=200&page=$PAGE" -H "$AUTH"; done |
  jq -r --arg base "^$PREFIX-(m[0-9]+-[0-9a-f]{16}|[0-9a-f]{12}-[0-9]+)$" \
    '.items[] | select(.name | test($base) or test("^oi-image-[0-9a-f]{24}$")) | [.id, .state, .name] | @tsv' |
  tee v0-snapshots.tsv
```

Remove the lines you want to keep from the two files, then delete the rest:

```bash
cut -f1 v0-sandboxes.tsv | xargs -I{} curl -sS -o /dev/null -w '{} %{http_code}\n' -X DELETE "$V0/sandbox/{}" -H "$AUTH"
cut -f1 v0-snapshots.tsv | xargs -I{} curl -sS -o /dev/null -w '{} %{http_code}\n' -X DELETE "$V0/snapshots/{}" -H "$AUTH"
```

Then run the first block again. It should list nothing, or only what you kept. An error in between
means that a list is incomplete.

## Common Issues

### `DAYTONA_API_URL must be https://api.daytona.com or unset`

Terraform, the deploy, the image build and the Node host stop here on purpose. An update must not
move a deployment to v2 unnoticed, and the key of another Daytona must not be sent to Daytona Cloud.
Follow [Upgrade from Daytona v0](#upgrade-from-daytona-v0) and remove the setting.

### A Session Says Its Sandbox Was Created on Daytona v0

The session is older than the upgrade. Choose **Discard and start fresh** to continue it in a new
sandbox. To keep its uncommitted files, get them out of the old sandbox first, as described in
[Delete What Is Left on v0](#delete-what-is-left-on-v0).

### Sessions Fail With `IMAGE_NOT_FOUND`

The control plane is configured with a base image that does not exist on v2. On a Node host, set
`DAYTONA_BASE_SNAPSHOT` to the full name that the [manual build](#manual-build) printed. On
Cloudflare, run `terraform apply` and deploy again.

### Creates Fail With `timeout_seconds (86400) exceeds ...`

Somebody has set a [timeout cap](https://www.daytona.com/docs/organizations#set-the-timeout-cap) for
your Daytona organization. Open-Inspect asks for 24 hours per run, and Daytona refuses a request
above the cap. Remove the cap, or raise it to 86400 seconds.

### `403` Errors While Creating, Stopping or Deleting

The API key lacks one of the [permissions](#required-configuration). Create a new key, because the
permissions of a key cannot be changed.

## References

- [Daytona v2 documentation](https://www.daytona.com/docs)
- [Sandbox lifecycle](https://www.daytona.com/docs/lifecycle) and
  [the capacity queue](https://www.daytona.com/docs/lifecycle#capacity-queue)
- [Images](https://www.daytona.com/docs/images)
- [Billing](https://www.daytona.com/docs/billing)
- [Daytona's guide from v0 to v2](https://www.daytona.com/docs/v0/upgrade-to-v2)
