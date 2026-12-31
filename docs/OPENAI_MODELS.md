# Using OpenAI Models

Open-Inspect supports OpenAI Codex models in addition to Anthropic Claude models. This guide covers
how to configure your deployment to use them.

OpenAI subscriptions are managed as installation-wide provider accounts. Sessions and automations
can use the installation default, select a specific account, or explicitly use API-key mode.

---

## Supported Models

See [Available Models — OpenAI](AVAILABLE_MODELS.md#openai) for supported model IDs, reasoning
effort options, and defaults.

Existing sessions and saved bot settings selecting `gpt-5.3-codex` or `gpt-5.3-codex-spark` resolve
to `openai/gpt-6-sol` when used. The retired models are no longer offered in the picker; update
saved defaults and automations to a model available to your account.

---

## Setup

### Step 1: Connect ChatGPT

1. Open **Settings > Model Providers**.
2. In the **OpenAI / ChatGPT** card, choose **Connect ChatGPT subscription**. Device authorization
   starts automatically.
3. Use **Open ChatGPT Settings** and enable device code authorization for Codex.
4. Use **Open Device Authorization**, then enter the code shown by Open-Inspect when OpenAI asks for
   it.
5. Keep the dialog open while Open-Inspect waits for authorization. The new account appears after
   OpenAI confirms the connection.

Open-Inspect creates the account as **ChatGPT account** by default. Use the pencil icon next to the
name afterward if you want a different display name. Provider accounts are shared by all admitted
users in this single-tenant deployment; they are not repository-scoped or private to their creator.

You can connect several ChatGPT accounts, including those of several people in one ChatGPT
workspace: each person's login is its own account. Connecting again with a login that is already
connected refreshes that account. **Reconnect** takes only the login of the person the account
belongs to; if that can't be confirmed, connect the login as a new account. The first account
becomes the default if OpenAI has no default connection yet; pick another per session, automation,
or integration, or change the default. Open-Inspect does not move work from one account to another
when a usage limit is reached; it can [carry on with an API key](#api-key-fallback) instead.

Open-Inspect tells people apart by the user ID in their login. A login that names no user can still
be connected, but only one of those fits in a workspace: a second one with a different email can't
be added as a new account either. A login that names neither a user nor an email can't be matched,
so it can't reconnect an account.

### Step 2: Configure Defaults

In the OpenAI section of **Settings > Model Providers**:

1. Choose **Make default** on the ChatGPT account. It is the default connection for interactive
   sessions and for Slack, GitHub, Linear, and unpinned automation runs alike.
2. To default to the API-key path instead, choose **Make default** on an OpenAI API-key row. A
   provider can hold several keys; the **default API key** (marked when there is a choice) is the
   key used whenever a session needs one, and **Make default API key** changes it without changing
   the default connection.

Defaults are resolved when a session starts. Changing them does not move a running session to a
different paid account.

### Step 3: Select Authentication

Choose an OpenAI model when creating a session and use the **OpenAI authentication** selector to
choose provider policy, a specific connected account, or **Use API key**. Account mode overrides
`OPENAI_API_KEY` for that session: the sandbox does not receive that variable, and the stored key is
not exposed under any other name. The one exception is the API key fallback, which hands the key to
the runtime plugin at the usage limit. An application that your repository starts in the sandbox and
that needs an OpenAI key must be given one another way, or the session must use **Use API key**.

Automation editors expose the same choices for every subscription provider. **Use defaults when each
run starts** resolves current policy for every run; selecting an account or API-key mode pins that
choice for future runs.

### API Key Fallback

A session on a ChatGPT account normally stops when the account reaches its usage limit. With the
fallback on, it carries on with the default OpenAI API key and goes back to the account after the
limit resets. OpenAI bills that use at API prices.

It is off until someone who can manage provider accounts sets a **Daily limit in USD** under **API
key fallback** in the OpenAI card. The card needs a connected ChatGPT account and an API key.

- **Which login a run used:** the session's timeline says when a run moves to the API key, with the
  reset time, and when it is back on the ChatGPT account. A run with neither note stayed on the
  account.
- **Daily limit:** all sessions share it, per UTC day, and the card shows today's use. It is checked
  before every model request. Requests that are already running still finish, so the total can end
  slightly above the limit. A running or interrupted request counts at an estimate until its cost is
  known. Costs come from catalog prices, not from OpenAI's bill, so also keep a budget on the key's
  project at OpenAI. Deleting a session doesn't free up what it used.
- **Going back:** the account is tried again at its reset, and at least once an hour before that in
  case it is available early.
- **Who it covers:** OpenCode sessions, including automations and integrations. Codex sessions still
  stop at the limit. Sessions whose sandbox started before the fallback was turned on use it from
  their next sandbox; turning it off applies from the next request.
- **Conversation history:** the account and the key belong to different OpenAI organizations, which
  can't read each other's encrypted reasoning. Messages and tool results carry over, and the earlier
  hidden reasoning is left out. If OpenCode has already compacted the conversation into an encrypted
  summary, OpenAI may refuse it, and the run then stops as it would without the fallback.

---

## How It Works

The OpenAI device authorization result is encrypted with `PROVIDER_ACCOUNTS_ENCRYPTION_KEY` in the
control plane and is never exposed to the browser or sandboxes. A session stores the selected
account ID, not credential material. When the sandbox needs OpenAI access, its runtime plugin calls
the sandbox-authenticated `POST /sessions/:id/provider-auth/openai/access-token` endpoint. The
control plane refreshes and rotates the account credential and returns only short-lived access
material.

The API key fallback is granted the same way. When ChatGPT answers that the usage limit is reached,
the runtime plugin asks `POST /sessions/:id/provider-auth/openai/api-key-fallback` before each
request it sends with the key. The control plane checks the daily limit and reserves the request's
estimated cost in one step, records the switch on the session, and only then returns the default API
key. The control plane takes the plugin's word that the limit was reached: while the fallback is on,
any running session on a connected account could ask for the key. The daily limit governs those
grants and the cost the plugin reports; a key already granted keeps working at OpenAI until it is
revoked there. The plugin reports what a request cost before it asks for the next one.

Children inherit their parent's pinned provider authentication. Disabling or archiving an account
blocks future broker calls, but an access token already issued to a running sandbox remains usable
until it expires.

## Deployment and Coexistence

`OPENAI_OAUTH_*` secrets are no longer read. Run the admin migration in **Settings > Migrations** to
move global ones into a connected account, and connect new ChatGPT accounts with the first-party
device authorization flow in Settings. Set a provider default when new sessions should use an
account. Defaults never move sessions that explicitly pinned an account or key.

---

## Troubleshooting

### Model doesn't appear in the dropdown

Ensure your deployment is up to date. OpenAI model support requires the latest version of
Open-Inspect.

### Session fails to start with an OpenAI model

Confirm that the selected/default OpenAI account is active and the account is verified. If the
session explicitly uses API-key mode, confirm an OpenAI API key is connected under **Settings >
Model Providers**.

### "Token refresh failed" errors

The OAuth grant may have been revoked, expired, or rotated elsewhere. Use **Reconnect** on the
existing account and complete the same device authorization flow. Reconnect preserves the account's
display name and must authenticate the same OpenAI account identity; connect a new provider account
if the identity changed.
