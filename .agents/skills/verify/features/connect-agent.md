# Connect an agent

The owner connects an MCP client, signs in, and chooses on a consent page what the client may do.

## Sub-features

- Client registration and PKCE sign-in.
- Separate read and write permissions.
- Refusal of denied, reused and missing credentials.

## How to get to it (user POV)

Add `/mcp` as a server in an MCP client. The browser opens, you sign in, untick what you do not want, and allow.

## Driving it with curl and MCP Inspector

Preconditions: Doctor passed.

`authorize <user> <form fields>` registers a client, signs in and answers the consent page. `token <user> <scopes>` also exchanges the code. Both use the real authorization server, so a failure is a finding: read `consent.html` and `token.json` in `$EVIDENCE`.

```sh
CALLBACK=http://127.0.0.1:9/cb
authorize() {
  ready || return 1
  JAR=$EVIDENCE/$1.jar; VERIFIER=$(openssl rand -hex 32)
  CHALLENGE=$(printf %s $VERIFIER | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d =)
  CLIENT=$(jq -n --arg uri $CALLBACK '{client_name: "Verify", redirect_uris: [$uri], token_endpoint_auth_method: "none"}' | request -s $URL/oauth/register -H 'Content-Type: application/json' --data @- | jq -r .client_id)
  request -sLG -b $JAR -c $JAR -H "X-Verify-User: $1" $URL/authorize -d response_type=code -d client_id=$CLIENT -d redirect_uri=$CALLBACK --data-urlencode "scope=mcp:read mcp:write" -d state=s -d resource=$URL/mcp -d code_challenge_method=S256 -d code_challenge=$CHALLENGE > $EVIDENCE/consent.html
  HANDLE=$(grep -o 'name="handle" value="[^"]*' $EVIDENCE/consent.html | cut -d'"' -f4)
  REPLY=$(request -s -o /dev/null -w '%{redirect_url}' -b $JAR -c $JAR -H "Origin: $URL" $URL/authorize -d handle=$HANDLE -d "$2")
}
token() {
  authorize $1 "decision=allow&$2" || return 1
  CODE=$(echo $REPLY | sed 's/.*[?&]code=\([^&]*\).*/\1/')
  echo -n "grant_type=authorization_code&client_id=$CLIENT&redirect_uri=$CALLBACK&code_verifier=$VERIFIER&code=$CODE&resource=$URL/mcp" > $EVIDENCE/exchange
  request -s $URL/oauth/token -d @$EVIDENCE/exchange > $EVIDENCE/token.json; jq -r .access_token $EVIDENCE/token.json
}
```

```sh
# Alice and Bob allow everything: each command stores a token.
ALICE=$(token alice "scope=mcp:read&scope=mcp:write"); BOB=$(token bob "scope=mcp:read&scope=mcp:write")
# Alice unticks editing: prints mcp:read alone.
READER=$(token alice "scope=mcp:read"); jq -r .scope $EVIDENCE/token.json
# The client lists its tools and their schemas are valid: exit 0.
inspect --header "Authorization: Bearer $ALICE" --method tools/list --strict > $EVIDENCE/tools.json 2> $EVIDENCE/tools.txt; echo "exit $?"
# No token: auth_required, exit 3.
inspect --method tools/list; echo "exit $?"
# Alice clicks Deny: the client gets error=access_denied and no code.
authorize alice decision=deny; echo $REPLY
# A client sends a used code again: invalid_grant.
token bob "scope=mcp:read" > /dev/null; request -s $URL/oauth/token -d @$EVIDENCE/exchange | jq -r .error
```

## Gotchas

- Nothing listens on `$CALLBACK`. curl reads the redirect and does not follow it.
- Do not reuse the code of a token you still need: the server may revoke that grant.
- `MCP_STORAGE_DIR` keeps Inspector away from saved logins in the home folder.
