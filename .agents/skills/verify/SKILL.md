---
name: verify
description: Verify system-design-chatgpt by running the app and Worker locally, signing in, taking an MCP client through the real OAuth flow, editing a board with its MCP tools and watching the edit arrive in the browser canvas. Use before shipping a change to MCP tools, OAuth, rooms, storage, the canvas or the MCP App views; skip for docs-only or test-only changes.
---

# Verify system-design-chatgpt

`pnpm ci:check` covers the suites. This drives what they fake: sign-in, OAuth consent, the Durable Object room and live edits. `test/verify/` stands in for shared auth only; its users `alice` and `bob` are made up. Run everything from the repository root in one shell.

## Launch

Port 5330 must be free; two runs cannot share it.

```sh
B=http://127.0.0.1:5330; OUT=$(mktemp -d); STATE=.cloudflare/verify; rm -rf $STATE
pnpm build:view
pnpm exec cf d1 migrations apply 44457e48-2445-4405-abc3-f5b514c6bee5 --local --persist-to $STATE --dir migrations
pnpm exec vite -c test/verify/vite.config.ts > $OUT/vite.log 2>&1 & VITE=$!
curl -s --retry 40 --retry-delay 1 --retry-connrefused $B/.well-known/oauth-protected-resource/mcp
```

Ready when the metadata names `http://127.0.0.1:5330/mcp`.

## Sign in as an MCP client

`token <user> <scopes>` registers a client, signs in, allows the consent page and exchanges the code with PKCE. It drives the real authorization server, so a failure here is a finding: read `$OUT/consent.html`, `$OUT/token.json` and `$OUT/vite.log`.

```sh
token() {
  JAR=$OUT/$1.jar; CB=http://127.0.0.1:9/cb; VERIFIER=$(openssl rand -hex 32)
  CHALLENGE=$(printf %s $VERIFIER | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d =)
  CLIENT=$(curl -s $B/oauth/register -H 'Content-Type: application/json' -d "{\"client_name\":\"Verify\",\"redirect_uris\":[\"$CB\"],\"token_endpoint_auth_method\":\"none\"}" | jq -r .client_id)
  curl -sLG -b $JAR -c $JAR -H "X-Verify-User: $1" $B/authorize -d response_type=code -d client_id=$CLIENT -d redirect_uri=$CB --data-urlencode "scope=mcp:read mcp:write" -d state=s -d resource=$B/mcp -d code_challenge_method=S256 -d code_challenge=$CHALLENGE > $OUT/consent.html
  HANDLE=$(grep -o 'name="handle" value="[^"]*' $OUT/consent.html | cut -d'"' -f4)
  CODE=$(curl -s -o /dev/null -w '%{redirect_url}' -b $JAR -c $JAR -H "Origin: $B" $B/authorize -d handle=$HANDLE -d decision=allow -d "$2" | sed 's/.*[?&]code=\([^&]*\).*/\1/')
  curl -s $B/oauth/token -d grant_type=authorization_code -d client_id=$CLIENT -d redirect_uri=$CB -d code_verifier=$VERIFIER -d "code=$CODE" -d resource=$B/mcp > $OUT/token.json
  jq -r .access_token $OUT/token.json
}
ALICE=$(token alice "scope=mcp:read&scope=mcp:write")
BOB=$(token bob "scope=mcp:read&scope=mcp:write")
READER=$(token alice "scope=mcp:read")
jq .scope $OUT/token.json
inspect() { npx -y @modelcontextprotocol/inspector@2.20.0 --cli --server-url $B/mcp --stored-auth-only --format json "$@"; }
call() { inspect --header "Authorization: Bearer $1" --method tools/call --tool-name "$2" --tool-args-json "$3"; }
```

The last scope is `mcp:read` alone: unticking a permission on the consent page must stick.

## Drive the tools, then try to break them

```sh
inspect --method tools/list
inspect --header "Authorization: Bearer $ALICE" --method tools/list --strict
BOARD=$(call $ALICE create_diagram '{"name":"Verify board"}' | jq -r .result.structuredContent.diagram)
call $ALICE apply_patch "{\"diagram\":\"$BOARD\",\"summary\":\"Add a cache\",\"ops\":[{\"op\":\"add_node\",\"kind\":\"cache\",\"label\":\"Sessions\",\"ref\":\"c\"},{\"op\":\"add_node\",\"label\":\"API\",\"ref\":\"a\"},{\"op\":\"connect\",\"from\":\"a\",\"to\":\"c\"},{\"op\":\"connect\",\"from\":\"a\",\"to\":\"nowhere\"}]}"
call $ALICE get_scene "{\"diagram\":\"$BOARD\"}"
inspect --header "Authorization: Bearer $ALICE" --method tools/call --tool-name open_canvas --app-info
call $BOB get_scene "{\"diagram\":\"$BOARD\"}"
call $READER apply_patch "{\"diagram\":\"$BOARD\",\"ops\":[{\"op\":\"remove\",\"target\":\"API\"}]}"
call $ALICE apply_patch "{\"diagram\":\"$BOARD\",\"ops\":[]}"
call $ALICE get_screenshot "{\"diagram\":\"$BOARD\"}"
curl -s -w ' %{http_code}\n' -b $OUT/bob.jar $BOARD
```

Expect exit **3** without a token and **0** for the listing. The patch reports 1 failed operation, `no element "nowhere"`, and keeps the other three: the scene has two nodes and one edge. `--app-info` shows `hasApp: true`. Then every call must be refused: Bob's exits **5** (`invalid or revoked diagram link`), the read-only one exits **1** (`Insufficient scope`), the empty patch and the screenshot with no open tab exit **5**, and Bob's page is a 403.

## Drive the canvas

```sh
pw() { (cd $OUT && npx -y @playwright/cli@latest -s=sdchatgpt "$@"); }
pw open $BOARD
pw click "getByRole('link', { name: 'Sign in as alice' })"
pw find "Verify board"
call $ALICE apply_patch "{\"diagram\":\"$BOARD\",\"ops\":[{\"op\":\"add_node\",\"kind\":\"queue\",\"label\":\"Jobs\",\"place\":{\"right_of\":\"API\"}}]}"
pw find "Agent updated"
pw screenshot --filename=canvas.png
call $ALICE get_screenshot "{\"diagram\":\"$BOARD\"}" | jq -r '.result.content[] | select(.type=="image").data' | base64 -d > $OUT/agent.png
pw reload
pw screenshot --filename=reloaded.png
pw console
```

Look at all three images. The queue must appear in the open tab without a reload, in the agent's screenshot, and still be there after the reload. For canvas changes, also resize to a phone (`pw resize 390 844`): Excalidraw drops the footer there.

## Clean up

```sh
pw close; kill $VITE; rm -rf $STATE
```

## Report

Give each command, its exit code and the output that proves the change. If launch failed, quote `$OUT/vite.log`. State that shared auth was replaced and that `test/verify/vite.config.ts` sets `fetch_redirect_error`, which the deployed config does not, so this run cannot prove that deployed sign-in works. A ChatGPT host, event webhooks and Cloudflare's hosted D1, R2 and Durable Objects stay unverified. Against a deployed server, `apply_patch`, `restore` and `tidy` change the user's own boards and need their go-ahead.
