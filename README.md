<p align="center">
  <img src="public/icons/system-design-128.png" alt="" width="96" height="96" />
</p>

<h1 align="center">System Design for ChatGPT</h1>

<p align="center">
  Draw the system. Explain the trade-offs. Let your AI agent keep up.
</p>

<p align="center">
  <a href="https://github.com/aranlucas/system-design-chatgpt/actions/workflows/ci.yml"><img src="https://github.com/aranlucas/system-design-chatgpt/actions/workflows/ci.yml/badge.svg" alt="Checks" /></a>
</p>

System Design for ChatGPT is a collaborative Excalidraw canvas with a ChatGPT
sidebar app and conversation panel. You and your agent work on the same diagram:
the agent sees components and connections, edits them through MCP, and can discuss
trade-offs against the system design rubric.

Sign in, create a diagram, connect your agent to the deployment's `/mcp` endpoint, and
say “join” with your diagram URL:

```sh
claude mcp add --transport http system-design https://design.example.com/mcp
codex mcp add system-design --url https://design.example.com/mcp
```

Only the signed-in owner can view or edit a board. Old share links grant no access.
Screenshots, Mermaid conversion, and focus/point need an open canvas tab.

## Run locally

Use the Node version in `.node-version` and pnpm version in `package.json`.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Use the URL [Portless](https://github.com/vercel-labs/portless) prints. Its first run may
need permission to bind port 443 and trust its local certificate. Sign-in needs an HTTPS
development hostname you control that proxies to the app, plus the auth settings below.

`pnpm dev` gets the variables in [`.env.schema`](.env.schema) from Infisical, using a login in
the maintainer's macOS Keychain. Without that login, set `NO_INFISICAL=true` and supply the
values you need. Delete any old `.dev.vars`: it replaces these values.

`pnpm ci:check` runs every check. Install its browser once with
`pnpm exec e2e-web install chromium` (add `--with-deps` on Linux).

## Configure and deploy

`cloudflare.config.ts` contains this deployment's resource IDs. For your own, create D1, R2
and KV resources for production and preview with `pnpm exec cf`, replace the IDs and bucket
names there, and apply `migrations/` to each D1. Never point previews at production.

For each environment, create a separate confidential web client at
[Auth operator](https://auth.aranlucas.workers.dev/account/operator) with the
`authorization_code` grant, `client_secret_basic`, PKCE S256 and scopes
`openid profile email`. Register its exact HTTPS callback, never a wildcard or loopback URL:

- Production: `https://system-design-chatgpt.aranlucas.workers.dev/api/auth/callback/sidequest`
- Preview: `https://design-preview.example.com/api/auth/callback/sidequest`
- Development: `https://design-dev.example.com/api/auth/callback/sidequest`

Set these as Worker secrets, separately per environment:

| Secret                                 | Purpose                                                                                                |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET` | Shared auth client                                                                                     |
| `BETTER_AUTH_SECRET`                   | Fresh random value, at least 32 characters                                                             |
| `MCP_EVENT_CALLBACK_HOSTS`             | Optional. Exact, comma-separated hostnames of trusted MCP event receivers; empty rejects subscriptions |
| `OPENAI_APPS_CHALLENGE`                | Optional. OpenAI domain verification token                                                             |

Then run `pnpm run deploy`, or `pnpm deploy:preview`.

The extension still needs validation in a deployed ChatGPT development plugin.

This repository starts from
[System Design Companion at `64b5b41`](https://github.com/aranlucas/system-design-companion/tree/64b5b415c59ac8d2f1fdf77e70fcba66e3716984).
It has its own history and deployment configuration.
