---
name: verify
description: Verify system-design-chatgpt by running the app and Worker locally, signing in, taking an MCP client through the real OAuth flow, editing a board with its MCP tools and watching the edit arrive in the browser canvas. Use before shipping a change to MCP tools, OAuth, rooms, storage, the canvas or the MCP App views; skip for docs-only or test-only changes.
---

# Verify system-design-chatgpt

`pnpm ci:check` covers the suites. This drives what they fake: sign-in, OAuth consent, the Durable Object room and live edits. `test/verify/` replaces shared auth only; its users `alice` and `bob` are made up. It never reads `.env` or `.dev.vars`.

Run everything from the repository root in one zsh shell, after `pnpm install`.

## Launch

The server runs through portless, as `pnpm dev` does, but with a private proxy. Sign-in needs HTTPS, so the proxy makes its own certificate authority, which only these commands trust. Runs in two checkouts can share a machine; two runs in one checkout cannot, because they share `$STATE`.

```sh
EVIDENCE=${VERIFY_EVIDENCE:-$(mktemp -d)}; RUN=$(mktemp -d) && : > "$RUN/.verify-run" || RUN=; STATE=.cloudflare/verify; NAME=verify.system-design-chatgpt
DB=44457e48-2445-4405-abc3-f5b514c6bee5
export MCP_STORAGE_DIR=$EVIDENCE/inspector PORTLESS_STATE_DIR=$RUN/portless PORTLESS_HTTPS=1 PORTLESS_SYNC_HOSTS=0
export PORTLESS_PORT=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})')
export CURL_CA_BUNDLE=$PORTLESS_STATE_DIR/ca.pem
portless() { node_modules/.bin/portless "$@"; }
app() { exec node_modules/.bin/portless run --no-worktree --name $NAME node_modules/.bin/vite dev -c test/verify/vite.config.ts; }
launch() {
  rm -rf $STATE
  portless proxy start --https --unprivileged --skip-trust -p $PORTLESS_PORT < /dev/null &&
  pnpm build:view > $EVIDENCE/views.log 2>&1 &&
    pnpm exec cf d1 migrations apply $DB --local --persist-to $STATE --dir migrations < /dev/null || return 1
  app > $EVIDENCE/app.log 2>&1 < /dev/null & APP=$!
  URL=$(portless get $NAME --no-worktree)
  curl -sf -m 10 --retry 60 --retry-delay 1 --retry-all-errors $URL/.well-known/oauth-protected-resource/mcp | jq -e ".resource == \"$URL/mcp\""
}
launch; echo "launch $?"
```

`true` and `launch 0` mean the Worker answers under its own URL. If not, read the logs in `$EVIDENCE` and stop.

## Helpers

```sh
inspect() { NODE_EXTRA_CA_CERTS=$PORTLESS_STATE_DIR/ca.pem npx -y @modelcontextprotocol/inspector@2.20.0 --cli --server-url $URL/mcp --stored-auth-only --format json "$@"; }
call() { inspect --header "Authorization: Bearer $1" --method tools/call --tool-name $2 --tool-args-json "$3"; }
on() { jq -nc --arg diagram $BOARD "{diagram: \$diagram} + $1"; }
labels() { call $ALICE get_scene "$(on '{}')" | jq -c '[.result.structuredContent.nodes[].label]'; }
sql() { jq -n --arg sql "$1" '{sql: $sql}' | curl -s $URL/cdn-cgi/local/explorer/api/d1/database/$DB/raw -H 'Content-Type: application/json' --data @- | jq -c '.result[0].results.rows[]'; }
pw() { (cd $EVIDENCE && npx -y @playwright/cli@0.1.27 -s=verify-$APP "$@"); }
page() { pw --raw run-code "async page => { $1; return 'done'; }"; }
see() { page "await page.$1.first().waitFor({ timeout: 15000 })"; }
```

`on` adds the board's link to tool arguments. `see` waits for a Playwright locator. `sql` reads the local D1 database.

## Doctor

```sh
portless doctor > $EVIDENCE/portless.txt && echo "proxy is ours"
[ "$(portless list --json | jq -r '.routes[] | "\(.hostname) \(.pid)"')" = "$NAME.localhost $APP" ] && echo "route is ours"
lsof -a -p $APP -d cwd -Fn | grep -qxF "n$(pwd -P)" && echo "this checkout"
[ -z "$(find src/view src/shared vite.views.config.ts -type f -newer public/mcp-view.html)" ] && echo "views current"
curl -s -o /dev/null -w '%{redirect_url}\n' $URL/api/auth/login | grep -q "^$URL/verify/authorize" && echo "fake auth"
```

Expect all five lines. If one is missing, do not drive this instance. Vite serves the app and Worker from source, so only the MCP App views can be stale.

## Drive

[features/README.md](features/README.md) lists each feature. Run `connect-agent.md` first; it makes the tokens. Then run the ones your change touches, or all of them for a change to the Worker entry point, auth, rooms, D1 or `cloudflare.config.ts`.

## Evidence

Everything goes in `$EVIDENCE`, outside the repository. Open every screenshot. Pair each action with the scene, row or page it changed. The tokens and cookies there are made up.

## Clean up

```sh
pw close
kill $APP; wait $APP
portless list --json; [ -s "$PORTLESS_STATE_DIR/proxy.pid" ] && portless proxy stop
rm -rf $STATE; [ -f "${RUN:?}/.verify-run" ] && rm -rf "$RUN"; unset CURL_CA_BUNDLE
ls -d $EVIDENCE && git status --short
```

Expect `{"routes":[]}` and `Proxy stopped.` If Launch failed because another process had the port, there is no proxy of this run and nothing is stopped. Keep `$EVIDENCE`. The checkout must show only your own changes.

## Report

Give each command, its result and the evidence path. Say that shared auth was replaced, so this cannot prove deployed sign-in. A ChatGPT host was not run. Event webhooks and Cloudflare's hosted D1, R2 and Durable Objects were not covered. On a deployed server, `apply_patch`, `restore` and `tidy` change the user's own boards and need their go-ahead.
