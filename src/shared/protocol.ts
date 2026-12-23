// Wire protocol between canvas tabs and the DiagramRoom Durable Object.

/** A point of a linear element, relative to the element's x/y. */
export type Point = [number, number];

/** Minimal structural view of an Excalidraw element; everything else is passed through untouched. */
export interface El {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  version: number;
  versionNonce: number;
  isDeleted: boolean;
  index?: string | null;
  // eslint-disable-next-line anti-slop/no-unsafe-dictionary-type -- Versioned Excalidraw wire extensions are intentionally opaque and forwarded losslessly; only the named core fields are validated here. This index does not establish extension-field safety.
  [key: string]: unknown;
}

export interface Viewport {
  x: number;
  y: number;
  width: number;
  height: number;
  zoom: number;
}

/** Live cursor, in scene coordinates (Excalidraw's CollaboratorPointer). */
export interface Pointer {
  x: number;
  y: number;
  tool: "pointer" | "laser";
}

export type TabRpcMethod = "screenshot" | "mermaid" | "focus_view";

export interface FocusViewParams {
  elementIds: string[];
  mode: "focus" | "point";
  gesture?: "dot" | "heart";
}

export type ClientMessage =
  /** `confirm` asks the room to answer `saved` once it has stored the elements. */
  | { type: "update"; elements: El[]; confirm?: boolean }
  | {
      type: "presence";
      selection: string[];
      viewport?: Viewport;
      focused: boolean;
      username?: string;
    }
  | { type: "pointer"; pointer: Pointer; button: "up" | "down" }
  | { type: "rpc_result"; reqId: string; ok: true; data: unknown }
  | { type: "rpc_result"; reqId: string; ok: false; error: string };

export type ServerMessage =
  | { type: "init"; elements: El[]; name: string }
  | { type: "rename"; name: string }
  | { type: "update"; elements: El[]; origin: "human" | "agent" | "system" }
  /** Sent only to a tab whose update asked to `confirm`; older tabs do not know this type. */
  | { type: "saved" }
  | { type: "rpc"; reqId: string; method: "screenshot"; params: ScreenshotParams }
  | { type: "rpc"; reqId: string; method: "mermaid"; params: MermaidParams }
  | { type: "rpc"; reqId: string; method: "focus_view"; params: FocusViewParams }
  | { type: "peers"; count: number }
  /** Another tab's presence; relayed so Excalidraw can draw its cursor and selection. */
  | {
      type: "collaborator";
      id: string;
      username?: string;
      selection?: string[];
      pointer?: Pointer;
      button?: "up" | "down";
    }
  | { type: "collaborator_left"; id: string };

export interface ScreenshotParams {
  elementIds?: string[];
}

export interface ScreenshotResult {
  base64: string;
  mimeType: string;
}

export interface MermaidParams {
  source: string;
}

export interface MermaidResult {
  elements: El[];
}

export const AGENT_STROKE = "#6741d9";

/** Longest error a tab may send back in an `rpc_result`. */
export const MAX_RPC_ERROR_LENGTH = 1000;

/** WebSocket close code that tells a tab to stop reconnecting; its reason says why. */
export const FINAL_CLOSE = 1008;

/**
 * Closes the room sends about a tab's access or messages. Only a deleted board or a missing
 * sign-in is final. The 44xx closes are recoverable, so the tab reconnects.
 */
export const ROOM_CLOSE = {
  deleted: { code: FINAL_CLOSE, reason: "Diagram deleted" },
  signIn: { code: FINAL_CLOSE, reason: "Sign in again" },
  invalidMessage: { code: 4400, reason: "Invalid canvas message" },
  elementLimit: { code: 4413, reason: "Diagram element limit reached" },
} as const;
