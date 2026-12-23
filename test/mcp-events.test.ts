import { authDatabase } from "@test/helpers/auth.ts";
import worker from "@/worker/index.ts";
import {
  testCtx,
  makeEnv,
  makeRoom,
  makeRoomCtx,
  makeWs,
  testPrincipal,
  type TestEnv,
} from "@test/helpers/fakes.ts";
import { promiseResult } from "@/shared/promise-result.ts";
import { requiredTestValue } from "@test/helpers/required-test-value.ts";
import { strictFake } from "@test/helpers/strict-fake.ts";
import { sceneDataSchema } from "@/shared/schemas.ts";
import {
  rpcReplySchema,
  grantSchema,
  toolsListSchema,
  eventsListSchema,
  eventBodySchema,
} from "@test/helpers/response-schemas.ts";
import type { JsonInput } from "@test/helpers/response-schemas.ts";
import { z } from "zod";
// MCP Events: the catalog, the subscribe/unsubscribe contract, and signed delivery.
//
// The OAuth gate is covered in http.test.ts; these tests drive the MCP surface
// directly through handleMcp, which is the same seam the provider's apiHandler
// calls once a token has been verified.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { El } from "@/shared/protocol.ts";
import { deliverDiagramEvent, resetVerificationCache } from "@/worker/events.ts";
import { handleMcp } from "@/worker/mcp.ts";
import type { DiagramRoom } from "@/worker/room.ts";
import { createDiagram, listDiagrams, diagramUrl } from "@/worker/store.ts";
import { VIEW_URI, WORKSPACE_URI } from "@/worker/view.ts";

const PROTOCOL_VERSION = "2026-07-28";

const CALLBACK = "https://receiver.example.com/hooks/abc";

/** A Standard Webhooks secret: whsec_ plus base64 of 24 bytes. */
const SECRET = `whsec_${btoa("0123456789abcdef01234567")}`;

/** An element as a browser tab would send it over the socket. */
function rect(id: string, x: number, y: number): El {
  return {
    id,
    type: "rectangle",
    x,
    y,
    width: 160,
    height: 70,
    version: 1,
    versionNonce: 1,
    isDeleted: false,
    index: `a${id}`,
    frameId: null,
  };
}

/** One POST the server made to a callback URL. */
interface Delivery {
  url: string;
  headers: Record<string, string>;
  body: EventBody;
  raw: string;
}

/** The `data` of one delivered event, as a test reads it. */
type EventData = { diagram_id?: string; name?: string; snapshot_id?: string };

/** The body of one delivered event, as a test reads it. */
interface EventBody {
  challenge?: string;
  eventId?: string;
  name?: string;
  timestamp?: string;
  cursor?: null;
  type?: string;
  data?: EventData;
}

/** A JSON-RPC reply: either a result or an error, never both. */
interface RpcReply<T> {
  result?: T;
  error?: { code: number; data?: unknown };
}

/** What events/list returns. */
type EventsListResult = { events: ListedEvent[] };

const toolsMetadataSchema = toolsListSchema.extend({
  tools: z.array(
    z.looseObject({
      name: z.string(),
      _meta: z.record(z.string(), z.json()).optional(),
      outputSchema: z.record(z.string(), z.json()).optional(),
    }),
  ),
});

const readResourceSchema = z.object({
  contents: z.array(
    z.object({
      uri: z.string(),
      mimeType: z.string(),
      text: z.string(),
      _meta: z.record(z.string(), z.json()),
    }),
  ),
});

const renderSceneResultSchema = z.object({
  structuredContent: z.optional(sceneDataSchema),
  isError: z.boolean().optional(),
});

const workspaceResultSchema = z.object({
  structuredContent: z
    .object({
      diagrams: z.array(z.object({ name: z.string(), diagram: z.string() })),
      nextCursor: z.string().nullable(),
      activeDiagram: z.string().optional(),
      activeName: z.string().optional(),
    })
    .optional(),
  isError: z.boolean().optional(),
});

/** One entry of the events/list catalog. */
type ListedEvent = {
  name: string;
  description: string;
  delivery: string[];
  inputSchema: { required: string[]; properties: Record<string, JsonInput> };
  payloadSchema: { type: string };
};

/** What events/subscribe grants. */
type Grant = { id: string; refreshBefore: string; cursor: null };

/** The `delivery` and `arguments` an unsubscribe is keyed on. */
type UnsubscribeParams = {
  name: string;
  arguments: { diagram: string };
  delivery: { mode: "webhook"; url: string };
};

/** Lets a test intercept callback deliveries and decide how the endpoint answers. */
class Receiver {
  readonly deliveries: Delivery[] = [];
  /** When false, the endpoint never echoes the challenge, so verification fails. */
  echoChallenge = true;
  /** Status returned for event deliveries (the verification POST always gets 200). */
  eventStatus = 200;
  fetch = vi.fn((input: string | URL, init?: RequestInit) => {
    return promiseResult(() => {
      // The server always serializes the body once and signs those exact bytes.
      const body = eventBodySchema.parse(
        JSON.parse(z.string().parse(init?.body)),
      ) satisfies EventBody;

      this.deliveries.push({
        url: String(input),
        headers: Object.fromEntries(new Headers(init?.headers)),
        body,
        raw: z.string().parse(init?.body),
      });

      if (body.type === "verification") {
        if (!this.echoChallenge) {
          return new Response("nope", { status: 400 });
        }

        return Response.json({ challenge: body.challenge });
      }

      return new Response(null, { status: this.eventStatus });
    });
  });
  /** Deliveries that are events rather than control envelopes. */
  events(): Delivery[] {
    return this.deliveries.filter((d) => !("type" in d.body));
  }
}

let env: TestEnv;

let receiver: Receiver;

beforeEach(() => {
  env = makeEnv();
  receiver = new Receiver();
  // The verification cache is per-isolate soft state, so it has to be cleared
  // between tests that reuse the same principal and callback URL.
  resetVerificationCache();
  vi.stubGlobal("fetch", (input: string | URL, init?: RequestInit) => {
    return promiseResult(() => {
      if (new URL(input).hostname === "cloudflare-dns.com") {
        return Response.json({ Status: 0, TC: false, Answer: [{ type: 1, data: "8.8.8.8" }] });
      }

      return receiver.fetch(input, init);
    });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Send one JSON-RPC request on the 2026-07-28 era and return its result or error. */
function rpcResponse(
  method: string,
  params: Record<string, JsonInput>,
  principal = testPrincipal(),
) {
  const target =
    method === "resources/read"
      ? params.uri
      : // The 2026-07-28 header rules require Mcp-Name to mirror params.name.
        method === "tools/call" || method === "events/subscribe" || method === "events/unsubscribe"
        ? params.name
        : undefined;

  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json",
    "mcp-protocol-version": PROTOCOL_VERSION,
    "mcp-method": method,
  });

  const targetName = z.string().safeParse(target);

  if (targetName.success) {
    headers.set("mcp-name", targetName.data);
  }

  return handleMcp(
    new Request("https://design.example/mcp", {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          },
        },
      }),
    }),
    env.env,
    principal,
  );
}

async function rpc(...args: Parameters<typeof rpcResponse>) {
  const response = await rpcResponse(...args);
  const text = await response.text();

  // The handler answers over SSE, so the payload is in a data: frame.
  const frame = text
    .split("\n")
    .find((line) => line.startsWith("data: "))
    ?.slice("data: ".length);

  return rpcReplySchema.parse(JSON.parse(frame ?? text));
}

async function rpcParsed<T>(
  schema: z.ZodType<T>,
  ...args: Parameters<typeof rpc>
): Promise<RpcReply<T>> {
  const { result, ...reply } = await rpc(...args);

  return result === undefined ? reply : { ...reply, result: schema.parse(result) };
}

const rpcGrant = (...args: Parameters<typeof rpc>): Promise<RpcReply<Grant>> =>
  rpcParsed(grantSchema, ...args);

const rpcTools = (
  ...args: Parameters<typeof rpc>
): Promise<RpcReply<z.output<typeof toolsListSchema>>> => rpcParsed(toolsListSchema, ...args);

const rpcEvents = (...args: Parameters<typeof rpc>): Promise<RpcReply<EventsListResult>> =>
  rpcParsed(eventsListSchema, ...args);

async function newDiagram(name = "Board") {
  const d = await createDiagram(env.env, name, undefined, "subject1");

  return { ...d, link: diagramUrl("https://design.example", d.id) };
}

const boardResultSchema = z.object({
  isError: z.boolean().optional(),
  content: z.tuple([z.object({ text: z.string() }), z.object({ text: z.string() })]),
  structuredContent: z.looseObject({ diagram: z.string() }),
});

/** A successful tool result, in each of the channels a client may read. */
async function boardResult(name: string, args: Record<string, JsonInput>) {
  const { result, error } = await rpc("tools/call", { name, arguments: args });
  expect(error).toBeUndefined();
  const { isError, content, structuredContent } = boardResultSchema.parse(result);
  expect(isError).not.toBe(true);
  expect(JSON.parse(content[1].text)).toEqual(structuredContent);

  return { summary: content[0].text, data: structuredContent };
}

describe("board identity in edit results", () => {
  it.each([
    ["apply_patch", { ops: [{ op: "add_node", label: "API" }] }],
    ["tidy", {}],
    ["layout", {}],
    ["list_snapshots", {}],
  ])("%s names the board it used", async (tool, args) => {
    const board = await newDiagram("Payments");
    await newDiagram("Another board");
    await requiredTestValue(env.rooms.get(board.id)).applyPatch([{ op: "add_node", label: "Web" }]);
    const { summary, data } = await boardResult(tool, { diagram: board.link, ...args });
    expect(summary).toContain('"Payments"');
    expect(data.diagram).toBe("Payments");
  });

  it("import_mermaid names the board it drew on", async () => {
    const board = await newDiagram("Payments");
    // Only an open canvas tab can convert Mermaid, so stand in for the room's reply.
    vi.spyOn(requiredTestValue(env.rooms.get(board.id)), "importMermaid").mockResolvedValue({
      snapshotId: "before",
      added: 2,
    });

    const { summary, data } = await boardResult("import_mermaid", {
      diagram: board.link,
      source: "graph TD; A-->B",
    });

    expect(summary).toContain('"Payments"');
    expect(data).toEqual({ diagram: "Payments", snapshotId: "before", added: 2 });
  });

  it("snapshot and restore name the board without losing the version's own name", async () => {
    const board = await newDiagram("Payments");
    const saved = await boardResult("snapshot", { diagram: board.link, name: "Before cache" });
    expect(saved.summary).toContain('"Payments"');
    expect(saved.data).toMatchObject({ diagram: "Payments", name: "Before cache" });

    const restored = await boardResult("restore", {
      diagram: board.link,
      snapshot_id: z.string().parse(saved.data.id),
    });

    expect(restored.summary).toContain('"Payments"');
    expect(restored.data).toMatchObject({ diagram: "Payments", restored: saved.data.id });
  });
});

describe("public MCP tool metadata", () => {
  it("registers sidebar and conversation entrypoints in the Extensions wire metadata", async () => {
    expect(WORKSPACE_URI).toBe("ui://system-design-canvas/workspace-v2.html");
    const { result } = await rpcParsed(toolsMetadataSchema, "tools/list", {});

    const opener = requiredTestValue(
      requiredTestValue(result).tools.find((tool) => tool.name === "open_canvas"),
    );

    expect(opener["_meta"]).toMatchObject({
      ui: { resourceUri: WORKSPACE_URI, visibility: ["app"] },
    });
    expect(opener["_meta"]?.["openai/ui"]).toEqual({
      entrypoints: [{ type: "global" }, { type: "thread" }],
      preferredModelDisplayMode: "fullscreen",
    });
  });
  it("launches without required arguments and scopes the chooser to the signed-in owner", async () => {
    const mine = await createDiagram(env.env, "Mine", undefined, "subject1");
    await createDiagram(env.env, "Another user's board", undefined, "subject2");

    const reply = await rpcParsed(workspaceResultSchema, "tools/call", {
      name: "open_canvas",
      arguments: {},
    });

    expect(reply.error).toBeUndefined();
    expect(reply.result?.isError).not.toBe(true);
    expect(reply.result?.structuredContent?.diagrams).toHaveLength(1);
    expect(reply.result?.structuredContent?.diagrams[0]).toMatchObject({ name: "Mine" });
    expect(reply.result?.structuredContent?.diagrams[0].diagram).toBe(
      `https://design.example/d/${mine.id}`,
    );
  });
  it("accepts an owned board and rejects revoked links and invalid pagination", async () => {
    const board = await newDiagram("Shared");

    const reply = await rpcParsed(workspaceResultSchema, "tools/call", {
      name: "open_canvas",
      arguments: { diagram: board.link + "?k=legacy" },
    });

    expect(reply.result?.structuredContent?.activeDiagram).toBe(board.link);
    expect(reply.result?.structuredContent?.activeName).toBe("Shared");

    const invalid = await rpcParsed(workspaceResultSchema, "tools/call", {
      name: "list_diagrams",
      arguments: { cursor: "invalid" },
    });

    expect(invalid.result?.isError).toBe(true);
    env.db.write("DELETE FROM diagrams WHERE id = ?", board.id);

    const revoked = await rpcParsed(workspaceResultSchema, "tools/call", {
      name: "open_canvas",
      arguments: { diagram: board.link + "?k=legacy" },
    });

    expect(revoked.result?.isError).toBe(true);
  });
  it("serves a fullscreen workspace with only this deployment allowed as a nested editor", async () => {
    const assetFetch = vi
      .fn()
      .mockResolvedValue(new Response('<meta name="mcp-view"><b>__ORIGIN__</b>'));

    env.env.ASSETS = strictFake<Fetcher>({ fetch: assetFetch });

    const { result } = await rpcParsed(readResourceSchema, "resources/read", {
      uri: WORKSPACE_URI,
    });

    const resource = requiredTestValue(result).contents[0];
    expect(resource["_meta"]).toMatchObject({
      ui: { csp: { frameDomains: ["https://design.example"] } },
    });
    expect(resource["_meta"]["openai/ui"]).toEqual({
      availableDisplayModes: ["fullscreen"],
      preferredDisplayMode: "fullscreen",
    });
    expect(assetFetch).toHaveBeenCalledWith(
      expect.objectContaining({ url: "https://design.example/mcp-workspace.html" }),
    );
  });
  it("denies another subject the scene even with an existing library key", async () => {
    const board = await newDiagram();
    env.db.write(
      "INSERT INTO diagram_library (diagram_id, access_key) VALUES (?, ?)",
      board.id,
      "old-key",
    );

    const reply = await rpcParsed(
      renderSceneResultSchema,
      "tools/call",
      {
        name: "render_scene",
        arguments: { diagram: board.link + "?k=old-key" },
      },
      testPrincipal({ userId: "subject2" }),
    );

    expect(reply.result?.isError).toBe(true);
    expect(reply.result?.structuredContent).toBeUndefined();
  });

  it("renders scene data through MCP 2.0 and rejects a deleted diagram", async () => {
    const diagram = await newDiagram();

    const { result, error } = await rpcParsed(renderSceneResultSchema, "tools/call", {
      name: "render_scene",
      arguments: { diagram: diagram.link + "?k=old" },
    });

    expect(error).toBeUndefined();
    expect(result?.isError).not.toBe(true);
    expect(result?.structuredContent).toEqual({ name: "Board", url: diagram.link, elements: [] });
    env.db.write("DELETE FROM diagrams WHERE id = ?", diagram.id);

    const failed = await rpcParsed(renderSceneResultSchema, "tools/call", {
      name: "render_scene",
      arguments: { diagram: diagram.link + "?k=old" },
    });

    expect(failed.result?.isError).toBe(true);
  });
  it("advertises ChatGPT compatibility metadata on the MCP 2.0 transport", async () => {
    const { result } = await rpcParsed(toolsMetadataSchema, "tools/list", {});

    const scene = requiredTestValue(
      requiredTestValue(result).tools.find((tool) => tool.name === "get_scene"),
    );

    const render = requiredTestValue(
      requiredTestValue(result).tools.find((tool) => tool.name === "render_scene"),
    );

    expect(scene["_meta"]).toMatchObject({
      ui: { resourceUri: VIEW_URI },
      "openai/outputTemplate": VIEW_URI,
      "openai/widgetAccessible": true,
    });
    expect(render["_meta"]).toMatchObject({
      ui: { visibility: ["app"] },
      "openai/widgetAccessible": true,
      "openai/visibility": "private",
    });
    expect(render.outputSchema).toMatchObject({ required: ["name", "url", "elements"] });
  });
  it("serves the versioned UI resource with declared display modes and narrow CSP", async () => {
    env.env.ASSETS = strictFake<Fetcher>({
      fetch: vi.fn().mockResolvedValue(new Response('<meta name="mcp-view"><b>__ORIGIN__</b>')),
    });

    const { result, error } = await rpcParsed(readResourceSchema, "resources/read", {
      uri: VIEW_URI,
    });

    expect(error).toBeUndefined();
    expect(requiredTestValue(result).contents[0]).toMatchObject({
      uri: VIEW_URI,
      mimeType: "text/html;profile=mcp-app",
      text: '<meta name="mcp-view"><b>https://design.example</b>',
      _meta: {
        ui: { prefersBorder: true, csp: { resourceDomains: ["https://design.example"] } },
        "openai/ui": { availableDisplayModes: ["inline", "fullscreen"] },
        "openai/widgetCSP": {
          connect_domains: [],
          resource_domains: ["https://design.example"],
          redirect_domains: ["https://design.example"],
        },
      },
    });
  });
  it("advertises explicit safety hints for every tool, including the app-only view", async () => {
    const reply = await rpcTools("tools/list", {});
    expect(reply.error).toBeUndefined();
    const tools = requiredTestValue(reply.result).tools;
    expect(tools).toHaveLength(19);

    for (const tool of tools) {
      expect(tool.annotations?.readOnlyHint).toBeTypeOf("boolean");
      expect(tool.annotations?.destructiveHint).toBeTypeOf("boolean");
      expect(tool.annotations?.openWorldHint).toBeTypeOf("boolean");
    }

    for (const tool of tools.filter((candidate) => candidate.annotations?.readOnlyHint)) {
      expect(tool.annotations?.destructiveHint).toBe(false);
    }

    for (const name of ["apply_patch", "restore", "tidy", "layout"]) {
      expect(tools.find((tool) => tool.name === name)?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: true,
      });
    }

    expect(tools.find((tool) => tool.name === "render_scene")?.annotations).toMatchObject({
      readOnlyHint: true,
      destructiveHint: false,
    });
    expect(tools.find((tool) => tool.name === "focus_view")?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
    });
  });
});

/** The subscribe params every test shares. */
function subscribeParams(link: string, overrides: Record<string, JsonInput> = {}) {
  return {
    name: "diagram.changed",
    arguments: { diagram: link },
    delivery: { mode: "webhook", url: CALLBACK, secret: SECRET },
    ...overrides,
  };
}

describe("events/list", () => {
  it("advertises the catalog with schemas and webhook delivery", async () => {
    const { result } = await rpcEvents("events/list", {});
    const names = requiredTestValue(result).events.map((e) => e.name);
    expect(names).toEqual(["diagram.changed", "diagram.renamed", "diagram.checkpointed"]);

    for (const event of requiredTestValue(result).events) {
      expect(event.delivery).toEqual(["webhook"]);
      expect(event.inputSchema).toMatchObject({ required: ["diagram"] });
      expect(event.payloadSchema).toMatchObject({ type: "object" });
    }

    const changed = requiredTestValue(result).events[0];
    expect(changed.description).toMatch(/edited/i);
    // Agent edits are opt-in, so the model can see the loop is closed by default.
    expect(JSON.stringify(changed.inputSchema)).toContain("include_agent");
  });
});

describe("events/subscribe", () => {
  it("verifies the callback, stores the subscription and grants a TTL", async () => {
    const d = await newDiagram();
    const { result } = await rpcGrant("events/subscribe", subscribeParams(d.link));
    expect(requiredTestValue(result).id).toMatch(/^sub_/);
    expect(requiredTestValue(result).cursor).toBeNull();
    expect(Date.parse(requiredTestValue(result).refreshBefore)).toBeGreaterThan(Date.now());
    // The endpoint was challenged before any event could be sent to it.
    expect(receiver.deliveries[0].body).toMatchObject({ type: "verification" });

    const row = env.db.sql
      .prepare("SELECT * FROM mcp_event_subscriptions WHERE id = ?")
      .get(requiredTestValue(result).id);

    expect(row).toMatchObject({ user_id: "subject1", event_name: "diagram.changed" });
    expect(row?.key_hash).toBe("");
  });
  it("signs the verification challenge like any other delivery", async () => {
    const d = await newDiagram();
    await rpc("events/subscribe", subscribeParams(d.link));
    const { headers } = receiver.deliveries[0];
    expect(headers["webhook-id"]).toMatch(/^msg_verification_/);
    expect(headers["webhook-timestamp"]).toMatch(/^\d+$/);
    expect(headers["webhook-signature"]).toMatch(/^v1,[A-Za-z0-9+/=]+$/);
    expect(headers["x-mcp-subscription-id"]).toMatch(/^sub_/);
  });
  it("refuses to subscribe when the endpoint will not echo the challenge", async () => {
    const d = await newDiagram();
    receiver.echoChallenge = false;
    const { error } = await rpc("events/subscribe", subscribeParams(d.link));
    expect(requiredTestValue(error).code).toBe(-32015);
    expect(env.db.count("mcp_event_subscriptions")).toBe(0);
  });
  it("challenges a given principal and endpoint only once", async () => {
    const d = await newDiagram();
    await rpc("events/subscribe", subscribeParams(d.link));
    await rpc("events/subscribe", subscribeParams(d.link));
    expect(receiver.deliveries.filter((x) => x.body.type === "verification")).toHaveLength(1);
  });
  it("is idempotent for the same identity and refreshes the grant", async () => {
    const d = await newDiagram();
    const first = await rpcGrant("events/subscribe", subscribeParams(d.link));

    const second = await rpcGrant(
      "events/subscribe",
      subscribeParams(d.link, {
        ttlMs: 60 * 60 * 1000,
      }),
    );

    expect(requiredTestValue(second.result).id).toBe(requiredTestValue(first.result).id);
    expect(env.db.count("mcp_event_subscriptions")).toBe(1);
  });
  it("rejects a secret that is not a Standard Webhooks key", async () => {
    const d = await newDiagram();
    const bad = ["nope", `whsec_${btoa("short")}`, "whsec_!!!not-base64!!!"];

    const errors = await Promise.all(
      bad.map(async (secret) => {
        const { error } = await rpc(
          "events/subscribe",
          subscribeParams(d.link, { delivery: { mode: "webhook", url: CALLBACK, secret } }),
        );

        return requiredTestValue(error).code;
      }),
    );

    expect(errors).toEqual([-32602, -32602, -32602]);
  });
  it("rejects a non-https callback", async () => {
    const d = await newDiagram();

    const { error } = await rpc(
      "events/subscribe",
      subscribeParams(d.link, {
        delivery: { mode: "webhook", url: "http://x.example", secret: SECRET },
      }),
    );

    expect(requiredTestValue(error).code).toBe(-32602);
  });
  it("refuses a diagram link the caller cannot open", async () => {
    const d = await newDiagram();

    const { error } = await rpc(
      "events/subscribe",
      subscribeParams(d.link + "?k=legacy"),
      testPrincipal({ userId: "subject2" }),
    );

    expect(requiredTestValue(error).code).toBe(-32012);
  });
  it("refuses an unknown event name", async () => {
    const d = await newDiagram();
    const { error } = await rpc("events/subscribe", subscribeParams(d.link, { name: "nope" }));
    expect(requiredTestValue(error).code).toBe(-32011);
  });
});

describe("events/unsubscribe", () => {
  it("stops delivery and is idempotent", async () => {
    const d = await newDiagram();
    await rpc("events/subscribe", subscribeParams(d.link));
    const room = await makeRoom(env.env, d.id, d.name);
    // Background delivery; the subscription is removed before it settles.
    const changing = room.applyPatch([{ op: "add_node", label: "Web" }], "agent");

    const params: UnsubscribeParams = {
      name: "diagram.changed",
      arguments: { diagram: d.link },
      delivery: { mode: "webhook", url: CALLBACK },
    };

    expect((await rpc("events/unsubscribe", params)).result).toBeDefined();
    expect(env.db.count("mcp_event_subscriptions")).toBe(0);
    // Unsubscribing again changes nothing.
    expect((await rpc("events/unsubscribe", params)).result).toBeDefined();
    await changing;
    expect(env.db.count("mcp_event_subscriptions")).toBe(0);
  });
});

/** A diagram, a subscription to it, and a room wired to a drainable context. */
interface Watched {
  d: { id: string; name: string; link: string };
  room: DiagramRoom;
  ctx: ReturnType<typeof makeRoomCtx>;
}

/** Subscribe to one event on a fresh diagram, then hand back a room for it. */
async function watched(name = "diagram.changed", args: Record<string, JsonInput> = {}) {
  const d = await newDiagram();
  await rpc("events/subscribe", {
    ...subscribeParams(d.link, { name }),
    arguments: { diagram: d.link, ...args },
  });
  const ctx = makeRoomCtx();
  const room = await makeRoom(env.env, d.id, d.name, ctx.ctx);

  return { d, room, ctx } satisfies Watched;
}

describe("delivery", () => {
  it("delivers a human edit as a signed event", async () => {
    const { d, room, ctx } = await watched();
    // A person editing arrives over the socket, not through the ops layer.
    const socket = makeWs();
    await room.webSocketMessage(
      socket,
      JSON.stringify({ type: "update", elements: [rect("web", 10, 20)] }),
    );
    await ctx.drain();
    const events = receiver.events();
    expect(events).toHaveLength(1);
    expect(events[0].body).toMatchObject({
      name: "diagram.changed",
      cursor: null,
      data: { diagram_id: d.id, origin: "human", changed_count: 1 },
    });
    expect(events[0].body.eventId).toMatch(/^evt_/);
    expect(Date.parse(z.string().parse(events[0].body.timestamp))).toBeGreaterThan(0);
    // Signed per Standard Webhooks, with the subscription id for routing.
    expect(events[0].headers["webhook-id"]).toMatch(/^evt_/);
    expect(events[0].headers["webhook-signature"]).toMatch(/^v1,/);
    expect(events[0].headers["x-mcp-subscription-id"]).toMatch(/^sub_/);
  });
  it("withholds the agent's own edits so it cannot react to itself", async () => {
    const { room, ctx } = await watched();
    await room.applyPatch([{ op: "add_node", label: "Web" }], "agent");
    await ctx.drain();
    expect(receiver.events()).toHaveLength(0);
  });
  it("delivers the agent's own edits to a subscriber that opted in", async () => {
    const { d, room, ctx } = await watched("diagram.changed", { include_agent: true });
    await room.applyPatch([{ op: "add_node", label: "Web" }], "agent");
    await ctx.drain();
    const events = receiver.events();
    expect(events).toHaveLength(1);
    expect(events[0].body.data).toMatchObject({ diagram_id: d.id, origin: "agent" });
  });
  it("delivers renames", async () => {
    const { d, room, ctx } = await watched("diagram.renamed");
    await room.rename("Renamed board");
    await ctx.drain();
    expect(receiver.events()[0].body.data).toMatchObject({
      diagram_id: d.id,
      name: "Renamed board",
    });
  });
  it("delivers named checkpoints but not the automatic ones", async () => {
    const { d, room, ctx } = await watched("diagram.checkpointed");
    // Every agent edit snapshots first; that is noise, not a checkpoint.
    await room.applyPatch([{ op: "add_node", label: "Web" }], "agent");
    await ctx.drain();
    expect(receiver.events()).toHaveLength(0);
    await room.snapshot("before the interview", "named");
    await ctx.drain();
    const events = receiver.events();
    expect(events).toHaveLength(1);
    expect(events[0].body.data).toMatchObject({
      diagram_id: d.id,
      name: "before the interview",
    });
    expect(events[0].body.data?.snapshot_id).toEqual(expect.any(String));
  });
  it("only delivers to subscribers of that event", async () => {
    const { room, ctx } = await watched("diagram.renamed");
    await room.applyPatch([{ op: "add_node", label: "Web" }], "agent");
    await ctx.drain();
    expect(receiver.events()).toHaveLength(0);
  });
  it("keeps the share key out of the delivered payload", async () => {
    const { d, room, ctx } = await watched("diagram.renamed");
    await room.rename("Renamed");
    await ctx.drain();
    const body = JSON.stringify(receiver.events()[0].body);

    expect(body).not.toContain("?k=");
    expect(body).toContain(d.id);
  });
  it("does not retry a 410 Gone", async () => {
    const { room, ctx } = await watched("diagram.renamed");
    receiver.eventStatus = 410;
    await room.rename("Renamed");
    await ctx.drain();
    expect(receiver.deliveries).toHaveLength(2); // the challenge, then one attempt
  });
  it("leaves the edit working when delivery fails outright", async () => {
    const { d, room, ctx } = await watched("diagram.renamed");
    receiver.fetch.mockRejectedValue(new Error("connection refused"));
    await room.rename("Renamed");
    await ctx.drain();
    // The rename is committed locally regardless of the webhook.
    expect((await room.info()).name).toBe("Renamed");
    expect(d.id).toBeTruthy();
  });
});

/** Verify using the receiver's key and the actual transmitted bytes. */
async function validSignature(delivery: Delivery, secret = SECRET): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    "raw",
    Uint8Array.from(atob(secret.slice(6)), (c) => c.codePointAt(0) ?? 0),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );

  const signed = new TextEncoder().encode(
    `${delivery.headers["webhook-id"]}.${delivery.headers["webhook-timestamp"]}.${delivery.raw}`,
  );

  const signatures = delivery.headers["webhook-signature"].split(" ");

  const results = await Promise.all(
    signatures.map((signature) =>
      crypto.subtle.verify(
        "HMAC",
        key,
        Uint8Array.from(atob(signature.split(",")[1]), (c) => c.codePointAt(0) ?? 0),
        signed,
      ),
    ),
  );

  return results.some(Boolean);
}

describe("subscription validation and isolation", () => {
  it("rejects arguments that differ from the advertised schemas", async () => {
    const d = await newDiagram();

    const invalid = [
      { diagram: d.link, include_agent: "yes" },
      { diagram: d.link, unexpected: true },
      { diagram: 12 },
    ];

    const replies = await Promise.all(
      invalid.map((arguments_) =>
        rpc("events/subscribe", subscribeParams(d.link, { arguments: arguments_ })),
      ),
    );

    expect(replies.map((reply) => reply.error?.code)).toEqual([-32602, -32602, -32602]);
    expect(
      (
        await rpc(
          "events/subscribe",
          subscribeParams(d.link, {
            name: "diagram.renamed",
            arguments: { diagram: d.link, include_agent: true },
          }),
        )
      ).error?.code,
    ).toBe(-32602);
    expect(receiver.deliveries).toHaveLength(0);
  });
  it("rejects malformed URLs, credentials, IP literals and local destinations before fetching", async () => {
    const d = await newDiagram();

    const urls = [
      "https://",
      "https://localhost/cb",
      "https://internal.local/cb",
      "https://127.0.0.1/cb",
      "https://2130706433/cb",
      "https://[::1]/cb",
      "https://user:pass@receiver.example.com/cb",
      `${CALLBACK}#fragment`,
    ];

    const replies = await Promise.all(
      urls.map((url) =>
        rpc(
          "events/subscribe",
          subscribeParams(d.link, { delivery: { mode: "webhook", url, secret: SECRET } }),
        ),
      ),
    );

    expect(replies.map((reply) => reply.error?.code)).toEqual(urls.map(() => -32602));
    expect(receiver.fetch).not.toHaveBeenCalled();
  });
  it("enforces TTL boundaries and rejects negative, zero and fractional lifetimes", async () => {
    const d = await newDiagram();
    const now = Date.now();
    const short = await rpcGrant("events/subscribe", subscribeParams(d.link, { ttlMs: 1 }));
    expect(Date.parse(requiredTestValue(short.result).refreshBefore) - now).toBeGreaterThanOrEqual(
      5 * 60 * 1000,
    );

    const capped = await rpcGrant(
      "events/subscribe",
      subscribeParams(d.link, { ttlMs: 30 * 86400_000 }),
    );

    expect(
      Date.parse(requiredTestValue(capped.result).refreshBefore) - Date.now(),
    ).toBeLessThanOrEqual(7 * 86400_000);
    const finite = await rpcGrant("events/subscribe", subscribeParams(d.link, { ttlMs: null }));
    expect(requiredTestValue(finite.result).refreshBefore).not.toBeNull();

    const replies = await Promise.all(
      [-1, 0, 1.5].map((ttlMs) => rpc("events/subscribe", subscribeParams(d.link, { ttlMs }))),
    );

    expect(replies.map((reply) => reply.error?.code)).toEqual([-32602, -32602, -32602]);
  });
  it("normalizes argument order and omitted defaults", async () => {
    const d = await newDiagram();
    const first = await rpcGrant("events/subscribe", subscribeParams(d.link));

    const second = await rpcGrant(
      "events/subscribe",
      subscribeParams(d.link, {
        arguments: { include_agent: false, diagram: d.link },
      }),
    );

    expect(requiredTestValue(second.result).id).toBe(requiredTestValue(first.result).id);
  });
  it("isolates subscriptions by user and consent grant", async () => {
    const d = await newDiagram();
    const own = await rpcGrant("events/subscribe", subscribeParams(d.link));

    const other = await rpcGrant(
      "events/subscribe",
      subscribeParams(d.link),
      testPrincipal({ authorizationId: "other-installation" }),
    );

    expect(requiredTestValue(other.result).id).not.toBe(requiredTestValue(own.result).id);

    const params = {
      name: "diagram.changed",
      arguments: { diagram: d.link },
      delivery: { mode: "webhook", url: CALLBACK },
    };

    await rpc("events/unsubscribe", params, testPrincipal({ userId: "someone-else" }));
    expect(env.db.count("mcp_event_subscriptions")).toBe(2);
    await rpc("events/unsubscribe", params);
    expect(
      env.db.count("mcp_event_subscriptions", "id = ?", requiredTestValue(own.result).id),
    ).toBe(0);
    expect(
      env.db.count("mcp_event_subscriptions", "id = ?", requiredTestValue(other.result).id),
    ).toBe(1);
  });
  it("allows unsubscribe after the diagram is deleted", async () => {
    const d = await newDiagram();
    await rpc("events/subscribe", subscribeParams(d.link));
    env.db.write(
      "INSERT INTO deleted_diagrams (diagram_id, deleted_at) VALUES (?, ?)",
      d.id,
      Date.now(),
    );

    const reply = await rpc("events/unsubscribe", {
      name: "diagram.changed",
      arguments: { diagram: d.link },
      delivery: { mode: "webhook", url: CALLBACK },
    });

    expect(reply.result).toBeDefined();
    expect(env.db.count("mcp_event_subscriptions")).toBe(0);
  });
  it("rejects an oversized verification response", async () => {
    const d = await newDiagram();
    receiver.fetch.mockResolvedValue(new Response("x".repeat(4097)));
    expect((await rpc("events/subscribe", subscribeParams(d.link))).error?.code).toBe(-32015);
    expect(env.db.count("mcp_event_subscriptions")).toBe(0);
  });
});

describe("webhook delivery lifecycle", () => {
  it("stops delivery when ownership transfers", async () => {
    const d = await createDiagram(env.env, "Library board", undefined, "subject1");
    const page = await listDiagrams(env.env, 50, undefined, "subject1");
    const entry = requiredTestValue(page.items.find((item) => item.id === d.id));
    expect(entry).not.toHaveProperty("key");

    const grant = await rpcGrant(
      "events/subscribe",
      subscribeParams(diagramUrl("https://design.example", entry.id), {
        name: "diagram.renamed",
      }),
    );

    expect(grant.error).toBeUndefined();
    expect(grant.result).toBeDefined();
    await deliverDiagramEvent(env.env, d.id, "diagram.renamed", {
      diagram_id: d.id,
      name: "Renamed",
    });
    expect(receiver.events()).toHaveLength(1);
    expect(receiver.events()[0].body.data).toMatchObject({ diagram_id: d.id, name: "Renamed" });
    env.db.write("UPDATE diagram_owners SET user_id = ? WHERE diagram_id = ?", "subject2", d.id);
    await deliverDiagramEvent(env.env, d.id, "diagram.renamed", {
      diagram_id: d.id,
      name: "Revoked",
    });
    expect(receiver.events()).toHaveLength(1);
    expect(env.db.count("mcp_event_subscriptions")).toBe(0);
  });

  it("generates verifiable signatures covering the exact payload", async () => {
    const { room, ctx } = await watched("diagram.renamed");
    await room.rename("Unicode: café 🌳");
    await ctx.drain();
    expect(await validSignature(receiver.deliveries[0])).toBe(true);
    expect(await validSignature(receiver.events()[0])).toBe(true);
    expect(await validSignature({ ...receiver.events()[0], raw: "tampered" })).toBe(false);
  });
  it("rotates secrets with five minutes of dual signatures", async () => {
    const { d, room, ctx } = await watched("diagram.renamed");
    const replacement = `whsec_${btoa("abcdefghijklmnopqrstuvwx")}`;
    const originalId = env.db.sql.prepare("SELECT id FROM mcp_event_subscriptions").get()?.id;

    const refreshed = await rpcGrant(
      "events/subscribe",
      subscribeParams(d.link, {
        name: "diagram.renamed",
        delivery: { mode: "webhook", url: CALLBACK, secret: replacement },
      }),
    );

    expect(requiredTestValue(refreshed.result).id).toBe(originalId);
    await room.rename("Rotated");
    await ctx.drain();
    expect(await validSignature(receiver.events()[0], SECRET)).toBe(true);
    expect(await validSignature(receiver.events()[0], replacement)).toBe(true);
    env.db.write("UPDATE mcp_event_subscriptions SET previous_secret_until = ?", Date.now() - 1);
    await room.rename("Window closed");
    await ctx.drain();
    expect(receiver.events()[1].headers["webhook-signature"].split(" ")).toHaveLength(1);
    expect(await validSignature(receiver.events()[1], replacement)).toBe(true);
  });
  it("stops delivery after subscription expiry", async () => {
    const { room, ctx } = await watched("diagram.renamed");
    env.db.write("UPDATE mcp_event_subscriptions SET expires_at = ?", Date.now() - 1);
    await room.rename("Expired");
    await ctx.drain();
    expect(receiver.events()).toHaveLength(0);
  });
  it("stops delivery when the consent grant is revoked", async () => {
    const { room, ctx } = await watched("diagram.renamed");
    env.kv.values.delete("grant:subject1:test-grant");
    await room.rename("Disconnected");
    await ctx.drain();
    expect(receiver.events()).toHaveLength(0);
    expect(env.db.count("mcp_event_subscriptions")).toBe(0);
  });
  it("stops delivery after ownership is removed or the diagram is deleted", async () => {
    const { d, room, ctx } = await watched("diagram.renamed");
    env.db.write("DELETE FROM diagram_owners WHERE diagram_id = ?", d.id);
    await room.rename("Revoked");
    await ctx.drain();
    expect(receiver.events()).toHaveLength(0);
    expect(env.db.count("mcp_event_subscriptions")).toBe(0);
    const second = await watched("diagram.renamed");
    env.db.write(
      "INSERT INTO deleted_diagrams (diagram_id, deleted_at) VALUES (?, ?)",
      second.d.id,
      Date.now(),
    );
    await second.room.rename("Deleted");
    await second.ctx.drain();
    expect(receiver.events()).toHaveLength(0);
  });
  it("keeps subscriptions through a new handler and verification-cache reset", async () => {
    const { room, ctx } = await watched("diagram.renamed");
    resetVerificationCache();
    await room.rename("After restart");
    await ctx.drain();
    expect(receiver.events()).toHaveLength(1);
  });
  it("retries transient HTTP and network failures with the same event ID", async () => {
    const { room, ctx } = await watched("diagram.renamed");
    receiver.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    receiver.fetch.mockRejectedValueOnce(new Error("network unavailable"));
    await room.rename("Retry");
    await ctx.drain();
    const calls = receiver.fetch.mock.calls.slice(1);
    expect(calls).toHaveLength(3);
    const ids = calls.map((call) => new Headers(call[1]?.headers).get("webhook-id"));
    expect(new Set(ids).size).toBe(1);
    expect(await validSignature(receiver.events()[0])).toBe(true);
  });
  it("bounds retries and does not retry a 413 or a permanent 400", async () => {
    const { d } = await watched("diagram.renamed");
    receiver.eventStatus = 503;
    await deliverDiagramEvent(env.env, d.id, "diagram.renamed", {
      diagram_id: d.id,
      name: "Bounded",
    });
    expect(receiver.events()).toHaveLength(3);
    receiver.eventStatus = 413;
    await deliverDiagramEvent(env.env, d.id, "diagram.renamed", {
      diagram_id: d.id,
      name: "Too large",
    });
    expect(receiver.events()).toHaveLength(4);
    receiver.eventStatus = 400;
    await deliverDiagramEvent(env.env, d.id, "diagram.renamed", {
      diagram_id: d.id,
      name: "Bad request",
    });
    expect(receiver.events()).toHaveLength(5);
  });
  it("cancels subsequent attempts when unsubscribe happens during a delivery", async () => {
    const { d, room, ctx } = await watched("diagram.renamed");
    receiver.fetch.mockImplementationOnce(async () => {
      await rpc("events/unsubscribe", {
        name: "diagram.renamed",
        arguments: { diagram: d.link },
        delivery: { mode: "webhook", url: CALLBACK },
      });

      return new Response(null, { status: 503 });
    });
    await room.rename("Cancelled");
    await ctx.drain();
    expect(receiver.fetch).toHaveBeenCalledTimes(2); // challenge + one delivery attempt
  });
});

it("exchanges a private single-use ticket for only the selected diagram and live grant", async () => {
  authDatabase(env.env);
  const board = await newDiagram();
  const other = await newDiagram();
  const params = { name: "editor_ticket", arguments: { diagram: board.link } };
  const denied = await rpc("tools/call", params, testPrincipal({ userId: "subject2" }));
  expect(denied.result?.isError).toBe(true);
  const readOnly = await rpcResponse("tools/call", params, testPrincipal({ scopes: ["mcp:read"] }));
  expect(readOnly.status).toBe(403);
  expect(readOnly.headers.get("www-authenticate")).toContain("insufficient_scope");
  const reply = await rpc("tools/call", params);

  const {
    _meta: { ticket },
  } = z.object({ _meta: z.object({ ticket: z.uuid() }) }).parse(reply.result);

  expect(JSON.stringify(reply.result?.content)).not.toContain(ticket);
  const origin = "https://design.example";

  const redeem = (id: string) =>
    worker.fetch(
      new Request(origin + "/api/embed/" + id, {
        method: "POST",
        headers: { origin },
        body: ticket,
      }),
      env.env,
      testCtx(),
    );

  const db = authDatabase(env.env);

  const until = z
    .number()
    .parse(db.prepare("SELECT ticket_until FROM editor_sessions").get()?.ticket_until);

  expect(until).toBeLessThanOrEqual(Date.now() + 60000);
  const now = vi.spyOn(Date, "now").mockReturnValue(until);

  try {
    expect((await redeem(board.id)).status).toBe(403);
  } finally {
    now.mockRestore();
  }

  expect((await redeem(other.id)).status).toBe(403);
  const response = await redeem(board.id);
  expect(response.status).toBe(204);
  expect((await redeem(board.id)).status).toBe(403);
  const cookie = requiredTestValue(response.headers.get("set-cookie"));
  expect(cookie).toContain("Partitioned");

  const read = (id: string) =>
    worker.fetch(
      new Request(origin + "/api/d/" + id, { headers: { cookie: cookie.split(";")[0] } }),
      env.env,
      testCtx(),
    );

  expect((await read(board.id)).status).toBe(200);
  expect((await read(other.id)).status).toBe(401);
  env.kv.values.delete("grant:subject1:test-grant");
  expect((await read(board.id)).status).toBe(401);
});
