# Design and trust boundaries

For setup commands, see [setup.md](setup.md). For the ChatGPT host adapter, see
[chatgpt-plugin-api.md](chatgpt-plugin-api.md).

## Architecture

```mermaid
flowchart LR
    Tab[Excalidraw tabs] -- WebSocket --> Worker[Worker: HTTP + MCP + OAuth]
    Agent[MCP client] -- Streamable HTTP --> Worker
    Host[ChatGPT workspace / MCP Apps preview] --> Worker
    Worker --> Room[One DiagramRoom per board]
    Room --> Scene[Pure scene engine]
    Room --> SQL[(DO SQLite: live scene)]
    Worker --> D1[(D1: index, ownership, subscriptions)]
    Room --> R2[(R2: snapshots, templates, files)]
    Worker --> KV[(KV: auth state)]
    Room -. signed webhooks .-> Receiver[Trusted MCP receiver]
```

HTTP and MCP delegate mutations to `DiagramRoom`; the room owns persistence,
broadcasts, versions and browser RPC. The pure scene engine has no I/O. Keeping
these responsibilities together lets human and agent edits share recovery rules.
MCP is stateless: every board tool receives the diagram URL rather than retaining an
agent's active board on the server.

The OAuth provider is loaded only for its protocol paths, so ordinary canvas traffic
avoids that dependency. Static assets must send canvas, API, socket, OAuth and verification
paths to the Worker before the SPA fallback; see `src/worker/oauth-paths.ts`.

## Edits and sync

Human updates use Excalidraw's version merge: higher version wins, then lower
`versionNonce`. Accepted changes persist in a SQLite transaction before broadcasting;
tabs reconcile them with Excalidraw. Deletions travel as tombstones. Expired tombstones
are collected only with no connected tabs; a tab offline beyond the retention window
can miss a deletion. Presence lives on WebSocket attachments to survive hibernation.

Tabs flush local changes at most every 60 ms while drawing. The room rate-limits
canvas updates in memory, per tab and per board, with headroom above that cadence;
there is one room per board, so the count is exact and adds no D1 call to an edit.
Exceeding it closes the tab with 1013; the tab reconnects and re-syncs from `init`.
A rejected message (4400) or a full board (4413) is also recoverable. While a full board
keeps refusing an edit, the tab stays editable, retries, offers **Download local copy** and
warns before leaving. Its updates then set `confirm`, and the room answers `saved` once it
has stored them, which clears the notice. Tombstones count towards the limit, so a tab does not send the deletion
of an element the room refused; deleting what did not fit therefore recovers the board. If
the room may have stored the element, its deletion is still sent. Only 1008, for a deleted
board or a missing sign-in, stops the tab from reconnecting.

Agent operations work on cloned elements and commit before broadcasting. Batches
return per-operation results and may partially succeed; callers must inspect those
results. An automatic snapshot precedes agent patches, Mermaid imports and explicit
layout. Tidy snapshots only when it finds a change. Labels can identify nodes only
when unique; stable IDs avoid ambiguity.

Tidy preserves design intent: it wraps notes, resolves spacing/overlaps and routes
connections without changing labels, colours or connectivity. Edited blocks yield
more readily than existing artwork. Full dagre layout is opt-in because it can
rearrange the design. Icons move as groups, including their artwork and caption.

Screenshots, Mermaid conversion and focus/point run in the most recently focused
canvas tab. With no tab, the room briefly waits for reconnect, then asks the user
to open the diagram URL. Reopen/focus the intended tab after a timeout; broadcasting
these requests to every tab could return another collaborator's selection or view.
Focus/point changes the viewport or marker without creating a scene version.

## Access and privacy

The Worker checks the signed-in owner's shared-auth `sub` before serving a canvas,
image, snapshot, API operation or WebSocket upgrade. Old query keys are ignored.
The login return path is restricted to the home page or a local diagram path.
Only the operator can assign an unowned board after verifying ownership.

MCP uses local OAuth grants bound to that same subject. All tools require
`mcp:read`, and write tools require `mcp:write`. The Worker checks ownership
for every diagram tool and event subscription. Template listing, cloning and
creation are owner-scoped. Deletion requires a same-origin owner request.

The Excalidraw element wire format preserves opaque extension fields while validating
core fields. Those extensions are compatibility data, not a validation guarantee for
arbitrary downstream use; see `src/shared/protocol.ts` and `src/shared/schemas.ts`.

## Recovery and erasure

D1 metadata and R2 objects are separate writes. Snapshots write R2 before D1; a crash
between them can orphan an object. Restore validates the stored scene, takes a safety
snapshot, then applies it, returning `undoSnapshotId`. There is no automatic snapshot
retention. The listing exposes the latest 50 named checkpoints and, separately, the
latest 30 automatic snapshots, so a displayed version list is not the complete
retained history.

Owner deletion records a marker and closes sockets before erasing files, snapshots,
subscriptions, library metadata and room contents. The ownership record and deletion
marker remain so an interrupted cleanup can be retried through the owner-authenticated
`DELETE /api/diagrams/:id` route. Independent template copies survive source deletion.
Use the application's owner route for retries so the revocation and erasure order is
preserved.

`ensureSchema` creates D1 tables on first use; there is no separate initial migration
command. The schema's authoritative definition is `src/worker/store.ts`.

## MCP events

Subscriptions are scoped to the owner and original OAuth consent grant. Delivery
rechecks the grant, current ownership, expiry and cancellation before each attempt.
A different installation cannot unsubscribe or rotate another installation's secret.
Agent changes are withheld unless `include_agent` is set, preventing feedback loops.
Payloads carry event metadata/counts, not scene elements or share keys; receivers
re-read the board with `get_scene` for detail.

Delivery runs outside the edit's critical path. Retries can duplicate an event and a
restart can drop it; there is no event log or replay (`cursor: null`). Consumers needing
certainty must re-read state. Unsubscribe, deletion and grant revocation stop future
delivery once visible; grant checks inherit KV consistency limits.

Receiver hostnames must be explicitly trusted. The implementation checks public A/AAAA
answers before each POST, requires HTTPS, refuses redirects and signs serialized bytes.
Workers fetch cannot pin the validated address while preserving hostname TLS checks,
so DNS preflight alone does not eliminate rebinding. Arbitrary user-controlled callback
hosts need an egress service with address pinning, not a broader allowlist.
See [event configuration](setup.md#mcp-events) for setup and live verification.

## Diagram library API

`GET /api/diagrams?limit=50&cursor=...` requires a browser session and returns
`{ items, nextCursor }`. The maximum page size is 100. Pass the cursor unchanged;
null marks the last page. Ordering is by creation time and ID, so newer inserts do
not shift later pages. Libraries omit templates, deleted boards and unowned legacy
boards. Saved templates are listed separately and remain private to their owner.

See [MCP result compatibility](structured-content.md) for the reason tool results
carry both text and structured data. Tool/prompt schemas in `src/worker/mcp.ts` and
the shared wire types are the authoritative API definitions.
