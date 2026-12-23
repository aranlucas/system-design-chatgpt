import { z } from "zod/mini";
import { rpcErrorMessage } from "./rpc-error.ts";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { convertToExcalidrawElements, exportScene, getCommonBounds } from "@excalidraw/excalidraw";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { Collaborator, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { AGENT_STROKE, type ClientMessage, type ServerMessage } from "../shared/protocol.ts";

/** The heart gesture being drawn: where, and when it started (it fades out). */
type Heart = { x: number; y: number; startedAt: number };

type RpcMessage = Extract<ServerMessage, { type: "rpc" }>;

const blobToBase64 = (b: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.addEventListener("load", () => {
      const result = z.string().safeParse(r.result);

      if (result.success) {
        resolve(result.data.split(",")[1]);
      } else {
        reject(new Error("Expected a data URL from FileReader"));
      }
    });
    r.addEventListener("error", () => reject(r.error ?? new Error("Failed to read image")));
    r.readAsDataURL(b);
  });

export function useCanvasAgent(
  apiRef: RefObject<ExcalidrawImperativeAPI | null>,
  send: (message: ClientMessage) => void,
  setAgent: (patch: Partial<Collaborator> | null) => void,
) {
  // The heart has no Excalidraw equivalent; the plain "point" gesture is drawn as the
  // agent's collaborator cursor instead.
  const [heart, setHeart] = useState<Heart | null>(null);
  const gestureTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (gestureTimer.current) {
        clearTimeout(gestureTimer.current);
      }
    },
    [],
  );

  const showFocus = useCallback(
    async (
      targets: readonly ExcalidrawElement[],
      mode: "focus" | "point",
      gesture: "dot" | "heart" = "dot",
    ) => {
      const a = apiRef.current;

      if (!a || !targets.length) {
        return false;
      }

      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      const groups = new Set(targets.flatMap((e) => e.groupIds));
      const ids = new Set(targets.map((e) => e.id));

      const elements = [
        ...targets,
        ...a
          .getSceneElements()
          .filter((e) => !ids.has(e.id) && e.groupIds.some((groupId) => groups.has(groupId))),
      ];

      if (mode === "focus") {
        a.setViewport({ target: elements, fit: "scale-down", animation: false });
      }

      // Wait for the viewport change to be applied before positioning the temporary pointer.
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => resolve());
      });
      const state = a.getAppState();
      const [left, top, right, bottom] = getCommonBounds(elements);
      const x = (left + right) / 2;
      const y = (top + bottom) / 2;

      const screen = {
        x: (x + state.scrollX) * state.zoom.value + state.offsetLeft,
        y: (y + state.scrollY) * state.zoom.value + state.offsetTop,
      };

      const visible =
        screen.x >= state.offsetLeft &&
        screen.x <= state.offsetLeft + state.width &&
        screen.y >= state.offsetTop &&
        screen.y <= state.offsetTop + state.height;

      if (gestureTimer.current) {
        clearTimeout(gestureTimer.current);
      }

      if (gesture === "heart") {
        setHeart(visible ? { ...screen, startedAt: performance.now() } : null);

        if (visible) {
          gestureTimer.current = setTimeout(() => setHeart(null), 2400);
        }
      } else {
        setAgent({
          username: "Agent",
          color: { background: AGENT_STROKE, stroke: AGENT_STROKE },
          pointer: { x, y, tool: "pointer" },
          selectedElementIds: Object.fromEntries(elements.map((e) => [e.id, true])),
        });
        gestureTimer.current = setTimeout(() => setAgent(null), 2400);
      }

      return visible;
    },
    [setAgent, apiRef],
  );

  // ---------- tab RPC (screenshot, mermaid) ----------
  const handleRpc = useCallback(
    async (msg: RpcMessage) => {
      const a = apiRef.current;

      try {
        if (!a) {
          throw new Error("canvas not ready");
        }

        if (msg.method === "screenshot") {
          const { elementIds } = msg.params;
          let elements = a.getSceneElements();

          if (elementIds?.length) {
            const want = new Set(elementIds);
            elements = elements.filter(
              (e) =>
                want.has(e.id) ||
                (Boolean(e.frameId) && want.has(e.frameId ?? "")) ||
                ("containerId" in e && Boolean(e.containerId) && want.has(e.containerId ?? "")),
            );
          }

          if (!elements.length) {
            throw new Error("nothing to render");
          }

          const blob = await exportScene({
            type: "png",
            data: {
              elements,
              appState: { viewBackgroundColor: "#ffffff" },
              files: a.getFiles(),
            },
            config: {
              theme: "light",
              canvasBackgroundColor: "#ffffff",
              maxWidthOrHeight: 1600,
              padding: 24,
            },
          });

          send({
            type: "rpc_result",
            reqId: msg.reqId,
            ok: true,
            data: { base64: await blobToBase64(blob), mimeType: "image/png" },
          });
        } else if (msg.method === "focus_view") {
          const { elementIds, mode, gesture } = msg.params;
          const ids = new Set(elementIds);
          const elements = a.getSceneElements().filter((e) => ids.has(e.id));

          if (!elements.length) {
            throw new Error("Target no longer exists in this tab");
          }

          const visible = await showFocus(elements, mode, gesture);
          send({
            type: "rpc_result",
            reqId: msg.reqId,
            ok: true,
            data: { mode, visible, elementIds: elements.map((e) => e.id) },
          });
        } else if (msg.method === "mermaid") {
          const { source } = msg.params;
          const { parseMermaidToExcalidraw } = await import("@excalidraw/mermaid-to-excalidraw");
          const { elements, files } = await parseMermaidToExcalidraw(source);

          // Diagram types Excalidraw can't draw natively come back as an image; keep its bytes
          // here so this tab uploads them once the room adds the element.
          if (files) {
            apiRef.current?.addFiles(Object.values(files));
          }

          const converted = convertToExcalidrawElements(elements, { regenerateIds: true });
          send({ type: "rpc_result", reqId: msg.reqId, ok: true, data: { elements: converted } });
        }
      } catch (e) {
        send({ type: "rpc_result", reqId: msg.reqId, ok: false, error: rpcErrorMessage(e) });
      }
    },
    [send, showFocus, apiRef],
  );

  return { heart, showFocus, handleRpc };
}
