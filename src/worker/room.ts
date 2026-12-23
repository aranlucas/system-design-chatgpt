import { activeSocket, editorIdentity, type EditorAccess } from "./editor-access.ts";
import { promiseResult } from "../shared/promise-result.ts";
import { safeParse, type $ZodType } from "zod/v4/core";
import {
  storedElementSchema,
  serverMessageSchema,
  storedElementsSchema,
  screenshotResultSchema,
  mermaidResultSchema,
  focusResultSchema,
} from "../shared/schemas.ts";
import { DurableObject } from "cloudflare:workers";
import type {
  ClientMessage,
  El,
  MermaidResult,
  ScreenshotResult,
  ServerMessage,
  TabRpcMethod,
  Viewport,
  ScreenshotParams,
  MermaidParams,
  FocusViewParams,
} from "../shared/protocol.ts";
import { ROOM_CLOSE } from "../shared/protocol.ts";
import { Scene, graphView, type Author, type Op } from "./scene.ts";
import { deliverDiagramEvent, type DiagramEventData } from "./events.ts";
import { patchSnapshotName } from "./patch-name.ts";
import { copyFiles } from "./store.ts";
import {
  MAX_JSON_BYTES,
  MAX_SCENE_ELEMENTS,
  MAX_PATCH_OPS,
  ROOM_UPDATE_RATE,
  SOCKET_UPDATE_RATE,
  TokenBucket,
} from "./request-limits.ts";
import { socketMessageSchema } from "./socket-schema.ts";

type RpcSuccess = Extract<ClientMessage, { type: "rpc_result"; ok: true }>;

type RpcParams = ScreenshotParams | MermaidParams | FocusViewParams;

type PendingCall = { resolve: (message: RpcSuccess) => void; reject: (e: Error) => void };

type Tab = { ws: WebSocket; state: TabState };

type ElementRow = { json: string };

type TombstoneRow = { id: string; deleted_at: number };

type MetaRow = { k: string; v: string };

type FocusResult = { mode: string; visible: boolean; elementIds: string[] };

interface TabState {
  access: EditorAccess;
  /** Stable per-socket id, used as the Excalidraw collaborator id. */
  sid: string;
  username?: string;
  selection: string[];
  viewport?: Viewport;
  focusedAt: number;
}

export interface SnapshotMeta {
  id: string;
  name: string;
  kind: "auto" | "named";
  createdAt: number;
  elements: number;
}

function tabState(socket: WebSocket): TabState {
  // SAFETY: Only this room writes socket attachments, using TabState-checked objects in fetch and presence handling. Clients cannot write Cloudflare's server-side attachment storage.
  return socket.deserializeAttachment() as TabState;
}

function isTextFrame(value: string | ArrayBuffer): value is string {
  return typeof value === "string";
}

const RPC_TIMEOUT_MS = 20_000;

const NAMED_SNAPSHOT_LIMIT = 50;

const AUTO_SNAPSHOT_LIMIT = 30;

/**
 * How long a deleted element is kept before it is dropped from storage and `init`.
 * Tabs that were already connected need the tombstone to see the delete, so this
 * has to be longer than any realistic offline gap.
 */
export const TOMBSTONE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const collaborator = (tab: TabState): ServerMessage => ({
  type: "collaborator",
  id: tab.sid,
  username: tab.username,
  selection: tab.selection,
});

/** One diagram: live scene, tab sync, and the ops layer MCP (and later an in-room agent) calls. */
export class DiagramRoom extends DurableObject<Env> {
  private els = new Map<string, El>();
  /** Bumped on every write, so a long operation can tell whether edits landed meanwhile. */
  private edits = 0;
  private deletedAt = new Map<string, number>();
  private diagramId = "";
  private name = "Untitled";
  private pending = new Map<string, PendingCall>();
  private lastFocusAt = 0;
  private deleted = false;
  /** Canvas update allowances; hibernation only happens while idle, so resetting them then is fine. */
  private roomUpdates = new TokenBucket(ROOM_UPDATE_RATE);
  private socketUpdates = new WeakMap<WebSocket, TokenBucket>();
  /** Closed with 4413. Frames already in flight are dropped, so the tab knows none was stored. */
  private refusedSockets = new WeakSet<WebSocket>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.waitUntil(
      ctx.blockConcurrencyWhile(() => {
        return promiseResult(() => {
          const sql = ctx.storage.sql;
          sql.exec("CREATE TABLE IF NOT EXISTS elements (id TEXT PRIMARY KEY, json TEXT NOT NULL)");
          sql.exec("CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
          sql.exec(
            "CREATE TABLE IF NOT EXISTS tombstones (id TEXT PRIMARY KEY, deleted_at INTEGER NOT NULL)",
          );

          for (const row of sql.exec<ElementRow>("SELECT json FROM elements")) {
            const el = storedElementSchema.parse(JSON.parse(row.json));
            this.els.set(el.id, el);
          }

          for (const row of sql.exec<TombstoneRow>("SELECT id, deleted_at FROM tombstones")) {
            this.deletedAt.set(row.id, row.deleted_at);
          }

          // Tombstones written before this table existed start their TTL now.
          const untracked = [...this.els.values()].filter(
            (e) => e.isDeleted && !this.deletedAt.has(e.id),
          );

          if (untracked.length) {
            this.trackTombstones(untracked);
          }

          for (const row of sql.exec<MetaRow>("SELECT k, v FROM meta")) {
            if (row.k === "deleted") {
              this.deleted = row.v === "true";
            }

            if (row.k === "id") {
              this.diagramId = row.v;
            }

            if (row.k === "name") {
              this.name = row.v;
            }

            if (row.k === "focusAt") {
              this.lastFocusAt = Number(row.v);
            }
          }
        });
      }),
    );
  }

  // ---------- persistence ----------

  private setMeta(k: string, v: string) {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)", k, v);
  }

  private persist(changed: El[]) {
    const now = Date.now();
    const tombstoned = changed.filter((el) => el.isDeleted && !this.deletedAt.has(el.id));
    const revived = changed.filter((el) => !el.isDeleted && this.deletedAt.has(el.id));
    this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;

      for (const el of changed) {
        sql.exec(
          "INSERT OR REPLACE INTO elements (id, json) VALUES (?, ?)",
          el.id,
          JSON.stringify(el),
        );
      }

      for (const el of tombstoned) {
        sql.exec("INSERT OR REPLACE INTO tombstones (id, deleted_at) VALUES (?, ?)", el.id, now);
      }

      for (const el of revived) {
        sql.exec("DELETE FROM tombstones WHERE id = ?", el.id);
      }
    });
    // Publish in memory only after every write succeeds.
    this.edits++;

    for (const el of changed) {
      this.els.set(el.id, el);
    }

    for (const el of tombstoned) {
      this.deletedAt.set(el.id, now);
    }

    for (const el of revived) {
      this.deletedAt.delete(el.id);
    }
  }

  private trackTombstones(els: El[], now = Date.now()) {
    this.ctx.storage.transactionSync(() => {
      for (const el of els) {
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO tombstones (id, deleted_at) VALUES (?, ?)",
          el.id,
          now,
        );
      }
    });

    for (const el of els) {
      this.deletedAt.set(el.id, now);
    }
  }

  /**
   * Drop tombstones older than TOMBSTONE_TTL_MS. Only runs while no tab is connected: an
   * open tab may still hold a purged tombstone, and a later restore that brings the element
   * back at a lower version would then stay hidden in that tab.
   */
  private collectTombstones(now = Date.now()) {
    if (this.ownerSockets().length) {
      return 0;
    }

    const expired = [...this.deletedAt].flatMap(([id, at]) =>
      now - at >= TOMBSTONE_TTL_MS ? [id] : [],
    );

    if (!expired.length) {
      return 0;
    }

    this.ctx.storage.transactionSync(() => {
      for (const id of expired) {
        this.ctx.storage.sql.exec("DELETE FROM elements WHERE id = ?", id);
        this.ctx.storage.sql.exec("DELETE FROM tombstones WHERE id = ?", id);
      }
    });

    for (const id of expired) {
      this.els.delete(id);
      this.deletedAt.delete(id);
    }

    return expired.length;
  }

  // Hibernating sockets from before the owner-only cutover lack this marker.
  private ownerSockets() {
    return this.ctx.getWebSockets().filter((ws) => Boolean(tabState(ws)?.access));
  }

  private async authorized(ws: WebSocket) {
    const access = tabState(ws)?.access;

    if (access && (await activeSocket(this.env, this.diagramId, access).catch(() => false))) {
      return true;
    }

    ws.close(ROOM_CLOSE.signIn.code, ROOM_CLOSE.signIn.reason);

    return false;
  }

  private async activeSockets(except?: WebSocket) {
    const sockets = this.ctx.getWebSockets().filter((socket) => socket !== except);
    const valid = await Promise.all(sockets.map((ws) => this.authorized(ws)));

    return sockets.filter((_, index) => valid[index]);
  }

  private async broadcast(msg: ServerMessage, except?: WebSocket) {
    const data = JSON.stringify(msg);

    for (const ws of await this.activeSockets(except)) {
      try {
        ws.send(data);
      } catch {
        /* socket closing */
      }
    }
  }

  private async commit(scene: Scene, origin: "agent" | "system") {
    if (this.deleted) {
      throw new Error("Diagram deleted.");
    }

    if (scene.els.size > MAX_SCENE_ELEMENTS) {
      throw new Error("Diagram element limit reached.");
    }

    const changed = scene.changedElements();

    if (!changed.length) {
      return 0;
    }

    this.persist(changed);
    await this.broadcast({ type: "update", elements: changed, origin });
    this.emit("diagram.changed", {
      diagram_id: this.diagramId,
      origin,
      changed_count: changed.length,
    });

    return changed.length;
  }

  /**
   * Fire an MCP event at whoever subscribed to this diagram. Delivery is
   * best-effort and off the critical path: a webhook that hangs or fails must
   * never delay or fail the edit that triggered it.
   */
  private emit(name: string, data: DiagramEventData) {
    this.ctx.waitUntil(
      deliverDiagramEvent(this.env, this.diagramId, name, data).catch((e) =>
        // eslint-disable-next-line no-console -- Operational failure reporting must remain visible to the host error logs.
        console.error("mcp events:", e),
      ),
    );
  }

  // ---------- lifecycle ----------

  init(id: string, name: string) {
    return promiseResult(() => {
      this.diagramId = id;
      this.name = name;
      this.setMeta("id", id);
      this.setMeta("name", name);
    });
  }

  deactivate() {
    return promiseResult(() => {
      this.setMeta("deleted", "true");
      this.deleted = true;

      for (const ws of this.ctx.getWebSockets()) {
        try {
          ws.close(ROOM_CLOSE.deleted.code, ROOM_CLOSE.deleted.reason);
        } catch {
          /* already closed */
        }
      }

      for (const pending of this.pending.values()) {
        pending.reject(new Error("Diagram deleted"));
      }

      this.pending.clear();
    });
  }

  /** Retain only a deletion marker, so late sockets and RPCs cannot revive this room. */
  async erase() {
    await this.deactivate();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM elements");
      this.ctx.storage.sql.exec("DELETE FROM tombstones");
      this.ctx.storage.sql.exec("DELETE FROM meta");
      this.ctx.storage.sql.exec(
        "INSERT OR REPLACE INTO meta (k, v) VALUES (?, ?)",
        "deleted",
        "true",
      );
    });
    this.els.clear();
    this.deletedAt.clear();
    this.name = "Deleted";
    this.diagramId = "";
  }

  rename(name: string) {
    return promiseResult(async () => {
      this.name = name;
      this.setMeta("name", name);
      await this.broadcast({ type: "rename", name });
      this.emit("diagram.renamed", { diagram_id: this.diagramId, name });
    });
  }

  /** All elements (incl. tombstones) in z-order; Excalidraw re-indexes anything out of order. */
  private ordered(): El[] {
    return [...this.els.values()].toSorted((a, b) =>
      (a.index ?? "") < (b.index ?? "") ? -1 : (a.index ?? "") > (b.index ?? "") ? 1 : 0,
    );
  }

  // ---------- WebSocket (tabs) ----------

  fetch(request: Request): Promise<Response> {
    return promiseResult(async () => {
      if (this.deleted) {
        return new Response("Diagram deleted", { status: 410 });
      }

      if (request.headers.get("Upgrade") !== "websocket") {
        return new Response("expected websocket", { status: 426 });
      }

      const others = await this.activeSockets();
      const access = await editorIdentity(request, this.env, this.diagramId);

      if (!access || !(await activeSocket(this.env, this.diagramId, access))) {
        return new Response("Sign in again", { status: 403 });
      }

      // Before this tab joins, so its init never carries expired tombstones.
      this.collectTombstones();
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({
        access,
        sid: crypto.randomUUID(),
        selection: [],
        focusedAt: 0,
      } satisfies TabState);

      server.send(
        JSON.stringify({
          type: "init",
          elements: this.ordered(),
          name: this.name,
        } satisfies ServerMessage),
      );

      for (const ws of others) {
        const tab = tabState(ws);
        server.send(JSON.stringify(collaborator(tab)));
      }

      await this.broadcast({ type: "peers", count: this.ownerSockets().length });

      return new Response(null, { status: 101, webSocket: client });
    });
  }

  /** Spend the sender's allowance first, so a flooding tab drains its own budget before the board's. */
  private takeUpdateBudget(ws: WebSocket, now = Date.now()) {
    let socket = this.socketUpdates.get(ws);

    if (!socket) {
      socket = new TokenBucket(SOCKET_UPDATE_RATE, now);
      this.socketUpdates.set(ws, socket);
    }

    return socket.take(now) && this.roomUpdates.take(now);
  }

  webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    return promiseResult(() => this.handleSocketMessage(ws, raw));
  }

  private async handleSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (this.deleted) {
      return;
    }

    if (!(await this.authorized(ws))) {
      return;
    }

    const text = isTextFrame(raw) ? raw : new TextDecoder().decode(raw);

    if (new TextEncoder().encode(text).byteLength > MAX_JSON_BYTES) {
      ws.close(1009, "Message is too large");

      return;
    }

    let msg: ClientMessage;

    try {
      const parsed = socketMessageSchema.parse(JSON.parse(text));

      if (parsed.type !== "rpc_result") {
        msg = parsed;
      } else if (parsed.ok) {
        msg = { ...parsed, ok: true, data: parsed.data };
      } else {
        if (parsed.error === undefined) {
          throw new Error("Missing RPC error");
        }

        msg = { ...parsed, ok: false, error: parsed.error };
      }
    } catch {
      ws.close(ROOM_CLOSE.invalidMessage.code, ROOM_CLOSE.invalidMessage.reason);

      return;
    }

    switch (msg.type) {
      case "update": {
        if (this.refusedSockets.has(ws)) {
          return;
        }

        if (!this.takeUpdateBudget(ws)) {
          ws.close(1013, "Too many canvas updates");

          return;
        }

        const newIds = new Set(
          msg.elements.filter((el) => !this.els.has(el.id)).map((el) => el.id),
        );

        if (this.els.size + newIds.size > MAX_SCENE_ELEMENTS) {
          this.refusedSockets.add(ws);
          ws.close(ROOM_CLOSE.elementLimit.code, ROOM_CLOSE.elementLimit.reason);

          return;
        }

        const winners = new Map<string, El>();

        for (const el of msg.elements) {
          const cur = winners.get(el.id) ?? this.els.get(el.id);

          if (
            !cur ||
            el.version > cur.version ||
            (el.version === cur.version && el.versionNonce < cur.versionNonce)
          ) {
            winners.set(el.id, el);
          }
        }

        const accepted = [...winners.values()];

        if (accepted.length) {
          this.persist(accepted);
          await this.broadcast({ type: "update", elements: accepted, origin: "human" }, ws);
          this.emit("diagram.changed", {
            diagram_id: this.diagramId,
            origin: "human",
            changed_count: accepted.length,
          });
        }

        if (msg.confirm) {
          ws.send(JSON.stringify({ type: "saved" } satisfies ServerMessage));
        }

        break;
      }

      case "presence": {
        const prev = tabState(ws);
        const focusedAt = msg.focused ? Date.now() : prev.focusedAt;

        const next: TabState = {
          access: prev.access,
          sid: prev.sid,
          username: msg.username === "" ? undefined : msg.username?.slice(0, 40),
          selection: msg.selection,
          viewport: msg.viewport,
          focusedAt,
        };

        ws.serializeAttachment(next);
        await this.broadcast(collaborator(next), ws);

        if (msg.focused && focusedAt - this.lastFocusAt > 1000) {
          this.lastFocusAt = focusedAt;
          this.setMeta("focusAt", String(focusedAt));
        }

        break;
      }

      case "pointer": {
        const { sid } = tabState(ws);
        await this.broadcast(
          { type: "collaborator", id: sid, pointer: msg.pointer, button: msg.button },
          ws,
        );
        break;
      }

      case "rpc_result": {
        const p = this.pending.get(msg.reqId);

        if (!p) {
          break;
        }

        this.pending.delete(msg.reqId);

        if (msg.ok) {
          p.resolve(msg);
        } else {
          p.reject(new Error(msg.error));
        }

        break;
      }
    }
  }

  webSocketClose(ws: WebSocket) {
    return promiseResult(async () => {
      ws.close();
      const { sid } = tabState(ws);
      await this.broadcast({ type: "collaborator_left", id: sid }, ws);
      // workerd may or may not still list the closing socket here; exclude it either way.
      const count = this.ownerSockets().filter((other) => other !== ws).length;
      await this.broadcast({ type: "peers", count }, ws);
    });
  }

  /** Most recently focused open tab — the "human's" tab. */
  private async primaryTab(): Promise<Tab | null> {
    let best: Tab | null = null;

    for (const ws of await this.activeSockets()) {
      const state = tabState(ws);

      if (!best || state.focusedAt > best.state.focusedAt) {
        best = { ws, state };
      }
    }

    return best;
  }

  private async callTab<T>(
    method: TabRpcMethod,
    params: RpcParams,
    schema: $ZodType<T>,
  ): Promise<T> {
    // Tabs auto-reconnect after a blip (~1.5s); give them a moment before giving up.
    let tab = await this.primaryTab();

    for (let i = 0; !tab && i < 12; i++) {
      // Sequential by design: poll until a tab reconnects.
      // oxlint-disable-next-line no-await-in-loop
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 250);
      });
      // oxlint-disable-next-line no-await-in-loop -- Verify each newly connected tab before sending the RPC.
      tab = await this.primaryTab();
    }

    if (!tab) {
      throw new Error("No canvas tab is open for this diagram. Ask the user to open the diagram.");
    }

    const open = tab;
    const reqId = crypto.randomUUID();

    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(reqId);
        reject(new Error(`canvas tab did not answer ${method} within ${RPC_TIMEOUT_MS / 1000}s`));
      }, RPC_TIMEOUT_MS);

      this.pending.set(reqId, {
        resolve: (message) => {
          clearTimeout(timer);
          const result = safeParse(schema, message.data);

          if (result.success) {
            resolve(result.data);
          } else {
            reject(new Error(`Canvas tab returned invalid ${method} data`));
          }
        },
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      open.ws.send(
        JSON.stringify(serverMessageSchema.parse({ type: "rpc", reqId, method, params })),
      );
    });
  }

  // ---------- ops layer (RPC) ----------

  info() {
    return promiseResult(() => {
      const live = [...this.els.values()].filter((e) => !e.isDeleted).length;

      return {
        id: this.diagramId,
        name: this.name,
        elements: live,
        tabs: this.ownerSockets().length,
        focusedAt: this.lastFocusAt,
      };
    });
  }

  getGraph() {
    return promiseResult(async () => {
      const tab = await this.primaryTab();
      const scene = new Scene(this.els.values());

      return { diagram: this.name, ...graphView(scene, new Set(tab?.state.selection ?? [])) };
    });
  }

  getRaw() {
    return promiseResult(() => {
      return this.ordered().filter((e) => !e.isDeleted);
    });
  }

  getSelection() {
    return promiseResult(async () => {
      const tab = await this.primaryTab();

      if (!tab) {
        return { tabOpen: false, selection: [] };
      }

      const sel = new Set(tab.state.selection);
      const g = graphView(new Scene(this.els.values()), sel);

      return {
        tabOpen: true,
        viewport: tab.state.viewport,
        nodes: (g.nodes ?? []).filter((entry) => sel.has(entry.id)),
        edges: (g.edges ?? []).filter((entry) => sel.has(entry.id)),
        notes: (g.notes ?? []).filter((entry) => sel.has(entry.id)),
        frames: (g.frames ?? []).filter((entry) => sel.has(entry.id)),
        sketches: (g.sketches ?? []).filter((entry) => sel.has(entry.id)),
      };
    });
  }

  async applyPatch(ops: Op[], author: Author = "agent", summary?: string) {
    if (ops.length > MAX_PATCH_OPS) {
      throw new Error("Too many operations in one patch.");
    }

    const snap =
      author === "agent"
        ? await this.snapshot(patchSnapshotName(ops, new Scene(this.els.values()), summary), "auto")
        : undefined;

    const scene = new Scene(this.els.values());
    const results = scene.apply(ops, author);
    const tidied = scene.tidy(scene.touchedFrames());
    const changed = await this.commit(scene, author === "agent" ? "agent" : "system");

    return { snapshotId: snap?.id, changed, results, tidied };
  }

  /**
   * Non-destructive cleanup of the whole diagram, or of some frames (null = top level).
   * Snapshotted first, unless there is nothing to change.
   */
  async tidy(frames?: string | (string | null)[], origin: "agent" | "system" = "agent") {
    const run = () => {
      const scene = new Scene(this.els.values());
      const list = frames === undefined ? undefined : [frames].flat();
      const scope = list && new Set(list.map((f) => (f === null ? null : scene.resolve(f).id)));

      return { scene, stats: scene.tidy(scope) };
    };

    const edits = this.edits;
    const first = run();

    if (!first.scene.changedElements().length) {
      return { snapshotId: undefined, changed: 0, ...first.stats };
    }

    const snap = await this.snapshot("before tidy", "auto");
    // Edits can land while the snapshot is written; only then tidy again from the current state.
    const { scene, stats } = this.edits === edits ? first : run();
    const changed = await this.commit(scene, origin);

    return { snapshotId: snap.id, changed, ...stats };
  }

  async layout(direction: "LR" | "TB", frame?: string) {
    const snap = await this.snapshot("before layout", "auto");
    const scene = new Scene(this.els.values());
    const moved = scene.layout(direction, frame);
    await this.commit(scene, "agent");

    return { snapshotId: snap.id, moved };
  }

  async importMermaid(source: string) {
    const { elements } = await this.callTab<MermaidResult>(
      "mermaid",
      { source },
      mermaidResultSchema,
    );

    return this.importMermaidElements(elements);
  }

  private async importMermaidElements(elements: MermaidResult["elements"]) {
    // Snapshot after conversion succeeds so a failed tab RPC leaves history untouched.
    const snap = await this.snapshot("before mermaid import", "auto");
    const scene = new Scene(this.els.values());
    const added = scene.addForeign(elements, "agent");
    await this.commit(scene, "agent");

    return { snapshotId: snap.id, added };
  }

  screenshot(elementIds?: string[]) {
    return promiseResult(() =>
      this.callTab<ScreenshotResult>("screenshot", { elementIds }, screenshotResultSchema),
    );
  }

  focusView(
    targets: string[],
    mode: "focus" | "point" = "focus",
    gesture: "dot" | "heart" = "dot",
  ) {
    return promiseResult(() => {
      const scene = new Scene(this.els.values());
      const elementIds = targets.map((target) => scene.resolve(target).id);

      return this.callTab<FocusResult>(
        "focus_view",
        {
          elementIds,
          mode,
          gesture,
        },
        focusResultSchema,
      );
    });
  }

  // ---------- snapshots & templates ----------

  async snapshot(name: string, kind: "auto" | "named" = "named"): Promise<SnapshotMeta> {
    if (this.deleted) {
      throw new Error("Diagram deleted.");
    }

    const diagramId = this.diagramId;
    const elements = await this.getRaw();

    const meta: SnapshotMeta = {
      id: crypto.randomUUID(),
      name,
      kind,
      createdAt: Date.now(),
      elements: elements.length,
    };

    await this.env.BUCKET.put(`snapshots/${diagramId}/${meta.id}.json`, JSON.stringify(elements));
    await this.env.DB.prepare(
      "INSERT INTO snapshots (id, diagram_id, name, kind, created_at, element_count) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(meta.id, diagramId, name, kind, meta.createdAt, meta.elements)
      .run();

    if (this.deleted) {
      await this.env.BUCKET.delete(`snapshots/${diagramId}/${meta.id}.json`);
      await this.env.DB.prepare("DELETE FROM snapshots WHERE id = ?").bind(meta.id).run();
      throw new Error("Diagram deleted.");
    }

    // Only checkpoints the user asked for. Every agent edit auto-snapshots, and
    // reporting those would bury the ones a person deliberately took.
    if (kind === "named") {
      this.emit("diagram.checkpointed", {
        diagram_id: this.diagramId,
        snapshot_id: meta.id,
        name,
      });
    }

    return meta;
  }

  /** Newest first. Each kind has its own cap, so agent edits cannot push out a named checkpoint. */
  async listSnapshots(): Promise<SnapshotMeta[]> {
    const newest = this.env.DB.prepare(
      "SELECT id, name, kind, created_at AS createdAt, element_count AS elements FROM snapshots WHERE diagram_id = ? AND kind = ? ORDER BY created_at DESC LIMIT ?",
    );

    const [named, auto] = await Promise.all([
      newest.bind(this.diagramId, "named", NAMED_SNAPSHOT_LIMIT).all<SnapshotMeta>(),
      newest.bind(this.diagramId, "auto", AUTO_SNAPSHOT_LIMIT).all<SnapshotMeta>(),
    ]);

    return [...named.results, ...auto.results].toSorted((a, b) => b.createdAt - a.createdAt);
  }

  async restore(snapshotId: string) {
    const obj = await this.env.BUCKET.get(`snapshots/${this.diagramId}/${snapshotId}.json`);

    if (!obj) {
      throw new Error(`snapshot ${snapshotId} not found`);
    }

    const target = storedElementsSchema.parse(await obj.json());
    const safety = await this.snapshot("before restore", "auto");
    const scene = new Scene(this.els.values());
    scene.restoreTo(target);
    await this.commit(scene, "system");

    return { restored: snapshotId, undoSnapshotId: safety.id };
  }

  /**
   * Save this diagram as template `templateId`: its elements and the image files they use.
   * Done here rather than in the caller so the elements never cross RPC: the stub's type for
   * El's opaque versioned extension fields cannot be expressed by the SDK's RPC mapping.
   */
  async saveAsTemplate(templateId: string) {
    const elements = await this.getRaw();
    await copyFiles(this.env, this.diagramId, templateId, elements);
    await this.env.BUCKET.put(`templates/${templateId}.json`, JSON.stringify(elements));
  }

  /** Seed a brand-new diagram from elements (saved template) — no snapshot needed. */
  seed(elements: El[]) {
    return promiseResult(async () => {
      const scene = new Scene(this.els.values());
      scene.addForeign(elements, "template");
      await this.commit(scene, "system");
    });
  }
}
