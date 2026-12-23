# Setup

## Run locally

Use the Node version in `.node-version` and pnpm version in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` builds both MCP views, then runs Vite through Portless. The usual URL is
`https://system-design-chatgpt.localhost`; linked worktrees receive a branch prefix.
Use the URL Portless prints. Its first run may need permission to bind port 443 and
trust its local certificate. Node clients outside Portless may need
`NODE_EXTRA_CA_CERTS=~/.portless/ca.pem`.

For shared sign-in, use an HTTPS development hostname you control that proxies
to the local app and preserves its public origin. Register that exact hostname
below, open it in the browser and create a diagram. Use the same origin for MCP.
Register the local MCP endpoint with your client:

```sh
claude mcp add --transport http system-design https://design-dev.example.com/mcp
codex mcp add system-design --url https://design-dev.example.com/mcp
```

Replace the example hostname with your actual HTTPS development host. Approve the OAuth flow, then tell the
agent “join” with your diagram URL. Use your deployment origin for a hosted server.

## Cloudflare resources and deployment

`cloudflare.config.ts` is the only Cloudflare configuration; there is no Wrangler config.
It holds the production bindings, the preview bindings (selected by `ctx.isPreview`), the
`DiagramRoom` Durable Object and the asset routing that keeps OAuth, MCP, API and WebSocket
paths on the Worker instead of the SPA fallback. It contains configured D1/KV IDs; for a new
deployment, provision your own resources and replace them there. The configured bucket
names also need to exist in your account. After changing bindings, regenerate
`worker-configuration.d.ts` with `pnpm cf-typegen` (secrets are declared in
`src/worker/secrets.d.ts`).

Provision matching production and preview resources:

```sh
pnpm exec cf d1 create --name system-design-chatgpt
pnpm exec cf r2 buckets create --name system-design-chatgpt
pnpm exec cf kv namespaces create --title system-design-chatgpt-oauth
pnpm exec cf d1 create --name system-design-chatgpt-preview
pnpm exec cf r2 buckets create --name system-design-chatgpt-preview
pnpm exec cf kv namespaces create --title system-design-chatgpt-preview-oauth
```

These commands use the repository's installed `cf` dependency. Copy each returned
D1/KV ID into its production or preview binding before deploying. Configure secrets
separately for each environment and register its actual OAuth callback origin.

```sh
pnpm deploy            # build and cf deploy --prebuilt
pnpm deploy:preview    # build preview and cf previews deploy --prebuilt
```

Preview builds select bindings through `ctx.isPreview` in `cloudflare.config.ts`.
Preview Durable Object storage is isolated; D1, R2 and OAuth KV are shared across
previews using the configured preview resources. Never point these bindings at
production when testing. Git-connected build commands and branch rules must be
configured in Cloudflare; this repository's GitHub workflow runs checks, not deployment.

## Shared auth

For each deployment, use **Create client** at [Auth operator](https://auth.aranlucas.workers.dev/account/operator).
Create a separate confidential web client with only the `authorization_code` grant,
HTTP Basic (`client_secret_basic`), PKCE S256 and scopes `openid profile email`.
The provider rejects client secrets sent in the request body. Register the exact
HTTPS callback on a non-loopback host. Replace the example preview and development
hosts with the actual deployed hostnames. Never register a wildcard or loopback URL.

- Production default — `https://system-design-chatgpt.aranlucas.workers.dev/api/auth/callback/sidequest`
- Preview — `https://design-preview.example.com/api/auth/callback/sidequest`
- Development — `https://design-dev.example.com/api/auth/callback/sidequest`

The ID token establishes identity. After verification, the Worker calls UserInfo
with the access token and requires the same `sub`. Profile fields come from UserInfo.
If email is absent, Better Auth stores an unverified `<sub>@users.sidequest.invalid`
placeholder. Ownership always uses the verified subject.

Logout only clears the local session. Leave post-logout URLs empty. Set
`AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET` and a fresh random `BETTER_AUTH_SECRET`
(at least 32 characters) separately in each Worker's secrets or in ignored
`.dev.vars` for development. Apply [the session schema](../migrations/0001-auth.sql) and
[the editor session schema](../migrations/0002-editor.sql)
to each environment's D1 before enabling sign-in. The existing OAuth KV remains
the MCP grant store. No shared-auth MCP resource registration is required.

The ChatGPT workspace requests an app-only `editor_ticket` with the owner's
read/write MCP authorization. The iframe sends the ticket from its URL fragment
to the Worker once, within 60 seconds. The Worker stores only hashes and sets a
separate Secure, HttpOnly, partitioned cookie for that diagram. The main login
cookie stays SameSite=Lax. Reopen the board in ChatGPT when the editor session
expires (15 minutes or the MCP token expiry, whichever comes first). Browsers
must support partitioned cookies. Revoking the MCP grant ends embedded access.
Local logout ends browser access. Sockets recheck the corresponding session
and ownership on incoming messages and before sending updates.

### Before merging

Share links stop working as credentials. Everyone who used one, including interviewers,
needs a shared-auth account from the operator. Only the mapped owner can open a
board. There is no additional diagram allowlist. Verify ownership before cutover.
Every owner and MCP user needs a shared Auth account. For a missing account,
an operator in the Auth checkout sets `D1_ACCOUNT_ID`, `D1_DATABASE_ID` and
`D1_API_TOKEN` for Auth's database and runs
`pnpm run create-user person@example.test "Display Name"` without `--admin`.
Save the generated password securely.

### Migrate ownership

Back up D1. Verify each numeric GitHub ID and the corresponding shared-auth
subject independently. Never infer pairs from email or display names. Keep a
private JSON file outside this checkout with pairs such as
`[["github%3A42","subject42"]]`. The offline runner emits read-only counts by
default. It never opens a database.

```sh
node scripts/map-owners.mjs < /private/pairs.json > /private/preview.sql
node scripts/map-owners.mjs --sql < /private/pairs.json > /private/remap.sql
```

The script rejects duplicate sources and destinations. Run the preview on a local
copy. Resolve every missing source or occupied destination before generating
updates. Review and apply the generated updates to
the matching D1 at cutover. Repeat per environment. Updates are idempotent and
include private templates. Unmapped rows stay private. Do not migrate sessions,
grants or subscriptions. Users sign in again, reconnect MCP and resubscribe.

### After merging

Share links no longer grant access. Anyone who used one needs a shared-auth account
from the operator and must own the diagram. Have users sign in again and bookmark
`/d/<id>`. Old URLs drop the secret at sign-in. Unowned boards remain inaccessible
until the operator verifies and assigns ownership. Existing key hashes and library
keys stay in D1 and are ignored. No token cleanup migration is required.
Retire the dedicated GitHub OAuth apps and remove `GITHUB_CLIENT_ID` and
`GITHUB_CLIENT_SECRET` from Worker settings and local files.

## Local checks

```sh
pnpm install --frozen-lockfile --strict-peer-dependencies
pnpm ci:check # TypeScript, Oxlint, Oxfmt, Vitest, and the production build
pnpm format   # Apply Oxfmt
```

The pre-push hook and the `ci` job run `pnpm ci:check`. Each check reports its
result even if another check fails.

Run the current browser suite against the production build:

```sh
pnpm exec e2e-web install chromium --with-deps # Linux prerequisites and browser
pnpm build
pnpm exec e2e run
```

On macOS, install Chromium with `pnpm exec e2e-web install chromium`.
Run the two historical proof steps from [CI](../.github/workflows/ci.yml) in
separate disposable clones with full Git history. Each proof temporarily replaces
source files. The browser proof restores the editor and the remaining browser
steps rebuild and run the full suite. Browser reports are written under `.e2e/`.

For bundle diagnosis, build the views first, then run `pnpm exec vite build --sourcemap`.
Run a normal build afterward to remove source maps.

## MCP events

Event discovery/subscriptions require MCP protocol `2026-07-28`. Configure
`MCP_EVENT_CALLBACK_HOSTS` with exact hostnames operated by trusted MCP receivers.
Obtain them from the connector callback configuration or the redacted `url` in a
`host_not_allowed` error. Client names are not callback hostnames; wildcards and
user-controlled domains must not be allowed.

Set the comma-separated hostnames as the `MCP_EVENT_CALLBACK_HOSTS` Worker secret.
For local development,
use `MCP_EVENT_CALLBACK_HOSTS=<trusted-callback-host>` in `.dev.vars`; configure preview
separately. An empty list rejects subscriptions while ordinary tools remain available.
Keep `global_fetch_strictly_public` enabled. See [event security and reliability](design.md#mcp-events)
for the DNS trust boundary and delivery limits.

Subscriptions default to 12 hours, bounded to 5 minutes–7 days. Refresh extends the
expiry and can rotate the signing secret, with a five-minute overlap. Webhooks carry
`webhook-id`, `webhook-timestamp`, `webhook-signature` and `X-MCP-Subscription-Id`.

Test in the intended host with sample data:

1. Connect authenticated `/mcp` and rescan. Confirm `diagram.changed`,
   `diagram.renamed`, and `diagram.checkpointed` are discovered.
2. Ask “watch this diagram and when I change it, tell me what you would add.”
   Confirm callback verification succeeds.
3. Edit, rename and save a named checkpoint; confirm delivery and a chat response.
4. Confirm agent edits are withheld unless `include_agent: true` was requested.
5. Unsubscribe and verify delivery stops. Revoke the connector and verify subscriptions
   stop after revocation becomes visible.

Repository transport tests use fake infrastructure and receiver APIs. They do not
establish that a deployed host can complete OAuth or accept callbacks.

## OpenAI domain verification

Set `OPENAI_APPS_CHALLENGE` to the portal's exact token.
`/.well-known/openai-apps-challenge` serves it as plain text and returns 404 when
unconfigured. Preserve Worker-first routing so the SPA cannot answer this request.
For host-specific checks, see [ChatGPT integration](chatgpt-plugin-api.md).
