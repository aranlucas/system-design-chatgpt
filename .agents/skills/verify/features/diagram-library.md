# Diagram library

The home page lists the signed-in owner's boards. The owner creates, renames and deletes them there and on the board.

## Sub-features

- Create a board from the home page.
- Rename a board.
- Delete a board after a confirmation.
- A list that holds only your own boards.

## How to get to it (user POV)

Open the site's home page and sign in.

## Driving it with playwright-cli

Preconditions: the tab from `live-canvas.md` is open, signed in as Alice.

```sh
# Create a board: its page opens under the new name.
drive_page "await page.goto('$URL/'); await page.getByLabel('Diagram name').fill('Scratch'); await page.getByRole('button', { name: 'Create', exact: true }).click(); await page.waitForURL('**/d/*')"
see "getByRole('button', { name: 'Rename diagram' }).filter({ hasText: 'Scratch' })"
SCRATCH=$(sql "SELECT id FROM diagrams WHERE name = 'Scratch'" | jq -r '.[0]'); echo $SCRATCH
# Rename it: the home page lists the new name.
drive_page "await page.getByRole('button', { name: 'Rename diagram' }).click(); await page.getByLabel('Diagram name').fill('Renamed'); await page.getByRole('button', { name: 'Save name' }).click(); await page.getByText('Diagram renamed').waitFor()"
drive_page "await page.goto('$URL/')"; see "getByRole('link', { name: 'Renamed' })"; see "getByRole('link', { name: 'Verify board' })"
pw screenshot --filename=library.png > /dev/null
# Bob asks for his list: 0 boards.
request -fsS -b "$EVIDENCE/bob.jar" "$URL/api/diagrams" | jq -se 'if length == 1 and .[0].items == [] then 0 else error("expected an empty library") end'
# Click Delete but cancel: the row stays.
pw click "getByRole('button', { name: 'Delete Renamed' })" | grep dialog; pw dialog-dismiss > /dev/null
sql "SELECT name FROM diagrams WHERE id = '$SCRATCH'"
# Delete and confirm: the link goes, no row is left, and the old address answers 403.
pw click "getByRole('button', { name: 'Delete Renamed' })" > /dev/null; pw dialog-accept > /dev/null
drive_page "await page.getByRole('link', { name: 'Renamed' }).waitFor({ state: 'detached' })"
sql "SELECT count(*) FROM diagrams WHERE id = '$SCRATCH'"
request -s -o /dev/null -w '%{http_code}\n' -b $EVIDENCE/alice.jar $URL/d/$SCRATCH
# Sign out: the sign-in link is back and the API refuses the list with 401.
drive_page "await page.getByRole('button', { name: 'Sign out' }).click()"; see "getByRole('link', { name: 'Sign in with shared auth' })"
request -s -o /dev/null -w '%{http_code}\n' $URL/api/diagrams
```

## Gotchas

- The confirmation is a browser dialog. playwright-cli answers it with its own commands; a handler in page code does not work.
- The list reloads every 10 seconds. A board the agent just made can take that long to show.
