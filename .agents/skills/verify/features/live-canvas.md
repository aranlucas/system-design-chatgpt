# Live canvas

The owner opens the board in a browser and sees the agent's edits arrive. The agent sees what the owner draws.

## Sub-features

- Sign-in that returns to the board.
- Agent edits in an open tab, with a notice.
- Human drawing that the agent can read.
- Screenshots the agent takes through the open tab.
- Phone layout.

## How to get to it (user POV)

Open the board's link and sign in.

## Driving it with playwright-cli

Preconditions: `agent-edits.md` has run, so `$BOARD` holds Sessions and API.

```sh
ready && echo '{"browser":{"launchOptions":{"args":["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE *.localhost, EXCLUDE 127.0.0.1"]},"contextOptions":{"ignoreHTTPSErrors":true}}}' > $EVIDENCE/pw.json
# Open the link signed out, then sign in: the board opens under its name.
pw open --config=$EVIDENCE/pw.json $BOARD > $EVIDENCE/open.txt
drive_page "await page.getByRole('link', { name: 'Sign in as alice' }).click()"
see "getByRole('button', { name: 'Rename diagram' }).filter({ hasText: 'Verify board' })"
# The agent adds a queue while the tab is open: "done" means the "Agent updated" notice was shown.
drive_page "await page.evaluate(() => new MutationObserver(() => { window.agentUpdated ||= document.body.innerText.includes('Agent updated') }).observe(document.body, { childList: true, subtree: true, characterData: true }))"
call $ALICE apply_patch "$(on '{ops: [{op: "add_node", kind: "queue", label: "Jobs", place: {right_of: "API"}}]}')" | jq .result.structuredContent.changed
drive_page "await page.waitForFunction(() => window.agentUpdated, null, { timeout: 15000 })"
pw screenshot --filename=canvas.png > /dev/null
# The agent takes a screenshot through the tab: agent.png is a PNG.
call $ALICE get_screenshot "$(on '{}')" | jq -r '.result.content[] | select(.type == "image").data' | base64 -d > $EVIDENCE/agent.png; file -b $EVIDENCE/agent.png
# The owner draws a box in empty space: the agent soon reads one more shape.
drive_page "await page.getByTitle(/^Rectangle/).click(); await page.mouse.move(500, 520); await page.mouse.down(); await page.mouse.move(700, 600, { steps: 5 }); await page.mouse.up()"
for i in {1..5}; do [ "$(labels | jq length)" = 4 ] && echo "agent sees the box" && break; done
# Reload: everything is still there.
drive_page "await page.reload()"; see "getByRole('button', { name: 'Rename diagram' }).filter({ hasText: 'Verify board' })"
pw screenshot --filename=reloaded.png > /dev/null
# On a phone the footer is gone, so the menu must offer Versions.
pw resize 390 844 > /dev/null; drive_page "await page.locator('.main-menu-trigger').click()"; see "getByText('Versions', { exact: true })"
pw screenshot --filename=phone.png > /dev/null
drive_page "await page.keyboard.press('Escape')"; pw resize 1280 720 > /dev/null; pw console > $EVIDENCE/console.txt; grep ERROR $EVIDENCE/console.txt
```

Open the four images. The queue must be in `canvas.png`, `agent.png` and `reloaded.png`, and the drawn box in `reloaded.png`.

## Gotchas

- The notice lasts 2.5 seconds, so the observer starts before the edit.
- The drawing step uses coordinates because the canvas has no elements to select.
- One console error is expected: Excalidraw uses `unload`, which the page's permissions policy blocks.
