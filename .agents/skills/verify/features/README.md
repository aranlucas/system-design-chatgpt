# Feature map

| Feature | File | Surface |
| --- | --- | --- |
| Connect an agent | [connect-agent.md](connect-agent.md) | OAuth, `/mcp` |
| Agent edits | [agent-edits.md](agent-edits.md) | MCP tools |
| Live canvas | [live-canvas.md](live-canvas.md) | Browser and MCP tools |
| Versions | [versions.md](versions.md) | Browser and MCP tools |
| Diagram library | [diagram-library.md](diagram-library.md) | Home page |

## Baseline preconditions

Run Launch, Helpers and Doctor from [SKILL.md](../SKILL.md) in the same shell. Run the files in the order above: each uses the tokens, board or browser session of the ones before it.

## Proof rules

- A success message is not proof. Read the scene, the row or the reloaded page.
- A refusal counts only if the board is unchanged afterwards.
- Look at the canvas. Its contents are pixels, so page text cannot show that a shape arrived.
- Say that sign-in used made-up users.
