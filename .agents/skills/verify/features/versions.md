# Versions

The owner saves named versions of a board and goes back to one. The app also saves a version before each agent edit.

## Sub-features

- Save and list named versions.
- Automatic versions before agent edits.
- Restore from the browser or the agent, which can itself be undone.

## How to get to it (user POV)

Choose **Versions** in the board's footer, or in the menu on a phone.

## Driving it with playwright-cli and MCP Inspector

Preconditions: `live-canvas.md` has run and its tab is still open, signed in as Alice.

```sh
# Save a version: the panel lists "Before cleanup", and D1 has it as a named version.
drive_page "await page.getByRole('button', { name: 'Versions', exact: true }).click()"
drive_page "await page.getByLabel('Version name').fill('Before cleanup'); await page.getByLabel('Version name').press('Enter')"
see "getByRole('listitem').filter({ hasText: 'Before cleanup' })"
sql "SELECT name, kind FROM snapshots WHERE diagram_id = '${BOARD##*/}' AND name = 'Before cleanup'"
# The agent removes the API: the list no longer has API.
call $ALICE apply_patch "$(on '{summary: "Drop the API", ops: [{op: "remove", target: "API"}]}')" > /dev/null; labels
# Restore the version in the browser: the notice names it and API is back.
drive_page "await page.getByRole('listitem').filter({ hasText: 'Before cleanup' }).getByRole('button', { name: 'Restore' }).first().click(); await page.getByText(/Restored .Before cleanup/).waitFor()"
labels
pw screenshot --filename=versions.png > /dev/null
# The agent lists versions: includes the named one and an automatic one for "Drop the API".
call $ALICE list_snapshots "$(on '{}')" | jq -r '.result.structuredContent.snapshots[] | "\(.kind) \(.name)"'
# Restore a version that does not exist: isError, exit 5, and the board keeps API.
call $ALICE restore "$(on '{snapshot_id: "nope"}')"; echo "exit $?"; labels
```

## Gotchas

- A restore first saves the current board, so the list grows by one.
- The panel refreshes after its own actions. It does not follow the agent's edits.
