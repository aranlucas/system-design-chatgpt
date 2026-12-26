---
name: verify
description: Verify system-design-chatgpt by running the app and Worker locally, signing in, taking an MCP client through the real OAuth flow, editing a board with its MCP tools and watching the edit arrive in the browser canvas. Use before shipping a change to MCP tools, OAuth, rooms, storage, the canvas or the MCP App views; skip for docs-only or test-only changes.
---

# Verify system-design-chatgpt

`pnpm ci:check` covers the suites. This drives what they fake: sign-in, OAuth consent, the Durable Object room and live edits. `test/verify/` replaces shared auth only; its users `alice` and `bob` are made up. It never reads `.env` or `.dev.vars`.

Run from the repository root in one fresh zsh. Use one run at a time. After edits, clean up and relaunch.

## Launch

Use a private HTTPS portless proxy without installing its CA. Copy tracked and nonignored working files except environment files. Install and run with an empty home, local D1 and a private Worker registry. Keep the printed recovery line.

```sh
setopt interactivecomments pipefail
NAME=verify.system-design-chatgpt DB=44457e48-2445-4405-abc3-f5b514c6bee5
files() { git ls-files -coz --exclude-standard -- ':!.env*' ':!.dev.vars*' ':!**/.env*' ':!**/.dev.vars*'; }
iso() { env -i "${private_env[@]}" "$@" </dev/null; }
pl() { (cd "$RUN/app" && iso node_modules/.bin/portless "$@"); }
local_http() { curl -q --noproxy '*' --cacert "$RUN/portless/ca.pem" -m 10 "$@"; }
launch() {
  local tmp
  APP= PORT= URL= RUN= CHECKED= OWNER= EVIDENCE=
  ps -p $$ -o pid= | grep -w "$$" >/dev/null && lsof -a -p $$ -d cwd -Fp | grep -Fx "p$$" >/dev/null || return 1
  tmp=$(mktemp -d /tmp/verify-sdc.XXXXXXXX) && [ -n "$tmp" ] && RUN=$(cd "$tmp" && pwd -P) || return 1
  EVIDENCE=${VERIFY_EVIDENCE:-$(mktemp -d)} && [ -n "$EVIDENCE" ] || return 1
  EVIDENCE=${EVIDENCE:A}
  [[ $EVIDENCE/ != ${PWD:A}/* && $EVIDENCE/ != $RUN/* ]] && mkdir -p "$EVIDENCE" && mkdir "$RUN/home" "$RUN/app" || return 1
  ID=$(stat -f '%d:%i' "$EVIDENCE") && OWNER=$(uuidgen) && [ -n "$OWNER" ] && (set -C; echo "$OWNER $RUN $EVIDENCE $ID" > "$RUN/.verify-run") || return 1
  printf 'RUN=%q OWNER=%q EVIDENCE=%q\n' "$RUN" "$OWNER" "$EVIDENCE"
  files > "$RUN/files" && tar --null -cf - -T "$RUN/files" > "$RUN/copy.tar" && tar -xf "$RUN/copy.tar" -C "$RUN/app" || return 1
  private_env=(PATH="$PATH" HOME="$RUN/home" HUSKY=0 CI=1 RAYON_NUM_THREADS=2 \
  PORTLESS_STATE_DIR="$RUN/portless" PORTLESS_HTTPS=1 PORTLESS_SYNC_HOSTS=0 \
  CLOUDFLARE_DEV_REGISTRY_PATH="$RUN/registry" MCP_STORAGE_DIR="$RUN/inspector")
  (cd "$RUN/app" && iso pnpm install --frozen-lockfile && iso pnpm build:view &&
    shasum public/mcp-{view,workspace}.html > "$RUN/views" &&
    iso pnpm exec cf d1 migrations apply "$DB" --local --persist-to "$RUN/app/.cloudflare/local-state" --dir migrations &&
    iso npm install --no-audit --prefix "$RUN/cli" @modelcontextprotocol/inspector@2.20.0 @playwright/cli@0.1.27) > "$EVIDENCE/build.log" 2>&1 || return 1
  PORT=$(node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})') &&
    private_env+=("PORTLESS_PORT=$PORT") && pl proxy start --https --unprivileged --skip-trust -p "$PORT" || return 1
  (cd "$RUN/app" && exec env -i "${private_env[@]}" node_modules/.bin/portless run --no-worktree --name "$NAME" node_modules/.bin/vite dev -c test/verify/vite.config.ts) </dev/null > "$EVIDENCE/app.log" 2>&1 & APP=$!
  echo "$APP" > "$RUN/app.pid" || return 1
  URL="https://$NAME.localhost:$PORT"
  local_http -sf --retry 60 --retry-delay 1 --retry-all-errors "$URL/.well-known/oauth-protected-resource/mcp" | jq -e --arg u "$URL/mcp" '.resource == $u'
}
launch
```

Expect `true`. On failure, read the logs in `$EVIDENCE`, clean up and stop.

## Helpers

```sh
owned() {
  local id
  [ -n "$OWNER" ] && [ -d "$RUN" ] && [ -d "$EVIDENCE" ] && [ -f "$RUN/.verify-run" ] &&
    [ "$RUN" = "$(cd "$RUN" && pwd -P)" ] && [ "$EVIDENCE" = "$(cd "$EVIDENCE" && pwd -P)" ] &&
    id=$(stat -f '%d:%i' "$EVIDENCE") && [ "$(cat "$RUN/.verify-run")" = "$OWNER $RUN $EVIDENCE $id" ]
}
current() {
  files | cmp - "$RUN/files" &&
    tar --null -cf - -T "$RUN/files" | cmp - "$RUN/copy.tar" &&
    [ "$(xargs -0 shasum -a 256 < "$RUN/files" | shasum)" = "$(cd "$RUN/app" && xargs -0 shasum -a 256 < "$RUN/files" | shasum)" ] &&
    (cd "$RUN/app" &&
      [ public/mcp-view.html -nt "$RUN/copy.tar" ] && [ public/mcp-workspace.html -nt "$RUN/copy.tar" ] && shasum -c "$RUN/views")
}
doctor() {
  local redirect
  CHECKED=
  owned && [ -n "$APP" ] && [ "$(cat "$RUN/app.pid")" = "$APP" ] && [ "$URL" = "https://$NAME.localhost:$PORT" ] &&
    pl doctor | grep -F 'PID file points to the responding proxy' &&
    pl list --json | jq -e --arg h "$NAME.localhost" --arg p "$APP" '[.routes[] | [.hostname, (.pid|tostring)]] == [[$h,$p]]' &&
    lsof -a -p "$APP" -d cwd -Fn | grep -Fx "n$RUN/app" && current && echo "views current" &&
    local_http -sf "$URL/.well-known/oauth-protected-resource/mcp" | jq -e --arg u "$URL/mcp" '.resource == $u' &&
    redirect=$(local_http -s -o /dev/null -w '%{redirect_url}' "$URL/api/auth/login") && [[ $redirect == "$URL/verify/authorize?"* ]] &&
    echo "fake auth" && CHECKED=$RUN
}
ready() { [ -n "$CHECKED" ] && [ "$CHECKED" = "$RUN" ] && doctor >/dev/null || { echo "STOP: run Doctor" >&2; return 1; }; }
request() { ready && local_http "$@"; }
inspect() { ready && iso env NODE_EXTRA_CA_CERTS="$RUN/portless/ca.pem" "$RUN/cli/node_modules/.bin/mcp-inspector" --cli --server-url "$URL/mcp" --stored-auth-only --format json "$@"; }
call() { inspect --header "Authorization: Bearer $1" --method tools/call --tool-name $2 --tool-args-json "$3"; }
on() { jq -nc --arg diagram $BOARD "{diagram: \$diagram} + $1"; }
labels() { call $ALICE get_scene "$(on '{}')" | jq -c '[.result.structuredContent.nodes[].label]'; }
sql() { jq -n --arg sql "$1" '{sql: $sql}' | request -s $URL/cdn-cgi/local/explorer/api/d1/database/$DB/raw -H 'Content-Type: application/json' --data @- | jq -c '.result[0].results.rows[]'; }
pw() { ready && (cd "$EVIDENCE" && iso "$RUN/cli/node_modules/.bin/playwright-cli" -s="$OWNER" "$@"); }
drive_page() { pw --raw run-code "async page => { $1; return 'done'; }"; }
see() { drive_page "await page.$1.first().waitFor({ timeout: 15000 })"; }
```

`on` adds the board's link to tool arguments. `see` waits for a Playwright locator. `sql` reads the local D1 database.

## Doctor

```sh
doctor
```

Expect the responding proxy, matching route, private app path, current views, matching resource and fake auth. Stop on any failure. Helpers recheck before acting.

## Drive

[features/README.md](features/README.md) lists each feature. Run `connect-agent.md` first; it makes the tokens. Then run the ones your change touches, or all of them for a change to the Worker entry point, auth, rooms, D1 or `cloudflare.config.ts`.

## Evidence

Everything goes in `$EVIDENCE`, outside the repository. Open every screenshot. Pair each action with the scene, row or page it changed. The tokens and cookies there are made up.

## Clean up

After interruption or a crash, paste the recovery line in a fresh shell first. Keep other processes out of the private directory. Discover surviving children by working directory, never by a saved PID alone. If inspection fails, retry before leaving.

```sh
owned() {
  local id
  [ -n "$OWNER" ] && [ -d "$RUN" ] && [ -d "$EVIDENCE" ] && [ -f "$RUN/.verify-run" ] &&
    [ "$RUN" = "$(cd "$RUN" && pwd -P)" ] && [ "$EVIDENCE" = "$(cd "$EVIDENCE" && pwd -P)" ] &&
    id=$(stat -f '%d:%i' "$EVIDENCE") && [ "$(cat "$RUN/.verify-run")" = "$OWNER $RUN $EVIDENCE $id" ]
}
list_ours() {
  local dirs pids p cmd file
  ps -p $$ -o pid= | grep -w "$$" >/dev/null && dirs=$(lsof -nP -a -u "$(id -u)" -d cwd -Fpn) &&
    printf '%s\n' "$dirs" | grep -Fx "p$$" >/dev/null || return 1
  pids=$(printf '%s\n' "$dirs" | awk -v run="n$RUN/" '/^p/ {p=substr($0,2)} index($0 "/",run)==1 {print p}') || return 1
  for file in "$RUN/app.pid" "$RUN/portless/proxy.pid"; do
    [ -f "$file" ] || continue
    p=$(cat "$file") && [[ $p =~ ^[1-9][0-9]*$ ]] || return 1
    if kill -0 "$p" 2>/dev/null; then printf '%s\n' "$pids" | grep -Fx "$p" >/dev/null || return 1; fi
  done
  while read -r p; do
    [ -n "$p" ] || continue
    cmd=$(ps -ww -p "$p" -o command=) || return 1
    case "$cmd" in
      node\ "$RUN/app/node_modules/"*|*/node\ "$RUN/app/node_modules/"*|"$RUN/app/node_modules/"*) echo "$p" ;;
      *) return 1 ;;
    esac
  done <<< "$pids"
}
clean_up() {
  local pids sig
  owned && list_ours >/dev/null || return 1
  if [ -x "$RUN/cli/node_modules/.bin/playwright-cli" ]; then
    (cd "$EVIDENCE" && env -i PATH="$PATH" HOME="$RUN/home" "$RUN/cli/node_modules/.bin/playwright-cli" -s="$OWNER" close) || return 1
  fi
  for sig in TERM TERM TERM KILL KILL; do
    pids=$(list_ours) || return 1
    [ -n "$pids" ] || break
    printf '%s\n' "$pids" | xargs kill -"$sig"
    sleep 0.5
  done
  pids=$(list_ours) && [ -z "$pids" ] && owned && rm -rf "${RUN:?}" && ls -d "$EVIDENCE" && git status --short
}
clean_up
```

## Report

Give each command, its result and the evidence path. Say that shared auth was replaced, so this cannot prove deployed sign-in. A ChatGPT host was not run. Event webhooks and Cloudflare's hosted D1, R2 and Durable Objects were not covered. On a deployed server, `apply_patch`, `restore` and `tidy` change the user's own boards and need their go-ahead.
