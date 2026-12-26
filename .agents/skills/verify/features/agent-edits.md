# Agent edits

A connected agent creates a board, edits it in batches and reads it back as components and connections.

## Sub-features

- Create a board and get its private link.
- Batch edits where one bad operation does not lose the rest.
- A diagram view for MCP App hosts.
- Refusal of other users and read-only clients.

## How to get to it (user POV)

Ask the connected agent to start a board, or give it a board's link, and describe the change.

## Driving it with MCP Inspector

Preconditions: `connect-agent.md` has run, so `$ALICE`, `$BOB` and `$READER` hold tokens.

```sh
# Create a board: prints its link, and D1 shows one owner row for it.
BOARD=$(call $ALICE create_diagram '{"name":"Verify board"}' | jq -r .result.structuredContent.diagram); echo $BOARD
sql "SELECT name, count(user_id) FROM diagrams JOIN diagram_owners ON diagram_id = id WHERE id = '${BOARD##*/}'"
# Add two parts, connect them, and connect to a part that does not exist: three true, then 'no element "nowhere"'.
call $ALICE apply_patch "$(on '{summary: "Add a cache", ops: [{op: "add_node", kind: "cache", label: "Sessions", ref: "c"}, {op: "add_node", label: "API", ref: "a"}, {op: "connect", from: "a", to: "c"}, {op: "connect", from: "a", to: "nowhere"}]}')" > $EVIDENCE/patch.json
jq -r '.result.structuredContent.results[] | "\(.ok) \(.error // "")"' $EVIDENCE/patch.json
# Read it back: Sessions and API, and one edge from API to Sessions.
call $ALICE get_scene "$(on '{}')" > $EVIDENCE/scene.json; jq -c '.result.structuredContent | [.nodes[].label], [.edges[] | .from, .to]' $EVIDENCE/scene.json
# The host asks for the view: true.
inspect --header "Authorization: Bearer $ALICE" --method tools/call --tool-name open_canvas --app-info | jq .appInfo.hasApp
# Bob uses the link: "invalid or revoked diagram link", exit 5. In the browser: 403.
call $BOB get_scene "$(on '{}')" > $EVIDENCE/bob.json 2>&1; echo "exit $?"; head -1 $EVIDENCE/bob.json | jq -c .result
request -s -w ' %{http_code}\n' -b $EVIDENCE/bob.jar $BOARD
# The read-only client edits: "Insufficient scope", exit 1.
call $READER apply_patch "$(on '{ops: [{op: "remove", target: "API"}]}')"; echo "exit $?"
# An empty batch: "Too small", exit 5.
call $ALICE apply_patch "$(on '{ops: []}')"; echo "exit $?"
# A screenshot with no open tab: "No canvas tab is open", exit 5.
call $ALICE get_screenshot "$(on '{}')"; echo "exit $?"
# After the refusals: still ["Sessions","API"].
labels
```

## Gotchas

- Inspector exits 5 when a tool returns `isError`. Exit 0 with an error in the text means the tool hid its failure.
- One failed operation does not fail the call. Read `results`.
