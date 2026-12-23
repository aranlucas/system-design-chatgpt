import { elementAttribute } from "../shared/element-attributes.ts";
import type { RemoteExcalidrawElement } from "@excalidraw/excalidraw/data/reconcile";
import { serverMessageSchema } from "../shared/schemas.ts";
import { z } from "zod/mini";
import { errorMessage } from "../shared/errors.ts";
import {
  CaptureUpdateAction,
  isInvisiblySmallElement,
  reconcileElements,
  restoreElements,
} from "@excalidraw/excalidraw";
import type { ExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type {
  Collaborator,
  ExcalidrawImperativeAPI,
  ExcalidrawProps,
  SocketId,
} from "@excalidraw/excalidraw/types";
import useWebSocket from "partysocket/use-ws";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  FINAL_CLOSE,
  ROOM_CLOSE,
  type ClientMessage,
  type El,
  type ServerMessage,
} from "../shared/protocol.ts";
import { displayName, remember } from "./local.ts";
import { useCanvasFiles } from "./use-canvas-files.ts";
import { useCanvasAgent } from "./use-canvas-agent.ts";

declare global {
  interface Window {
    excalidrawAPI: ExcalidrawImperativeAPI | null;
  }
}

type CollaboratorUpdate = { -readonly [K in keyof Collaborator]?: Collaborator[K] };

/** Collaborator id for the agent's transient cursor and selection outline. */
function socketId(value: string): SocketId {
  // SAFETY: Excalidraw's SocketId is only a nominal string brand; the caller supplies a validated server id or our reserved local "agent" id.
  return value as SocketId;
}

function restoreWireElements(elements: El[]) {
  // SAFETY: restoreElements is Excalidraw's importer/normalizer for serialized elements. This bridge supplies core-validated wire records; callers only consume the library's restored output, not the asserted input.
  const restored = restoreElements(elements as ExcalidrawElement[], null);

  // SAFETY: These library-normalized elements arrived from the server. RemoteExcalidrawElement adds only the provenance brand needed by reconciliation.
  return restored as RemoteExcalidrawElement[];
}

const AGENT = socketId("agent");

export function useCanvasRoom(id: string) {
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [name, setName] = useState("…");
  const [peers, setPeers] = useState(1);
  const [closedReason, setClosedReason] = useState<string>();
  const [loaded, setLoaded] = useState(false);
  const [boardFull, setBoardFull] = useState(false);
  useEffect(() => {
    if (loaded) {
      document.title = `${name} · System Design`;
    }
  }, [loaded, name]);
  const synced = useRef(new Map<string, number>()); // element id → last version exchanged with the room
  const receivedInit = useRef(false);
  const pendingSend = useRef<number | null>(null);
  const lastPresence = useRef("");
  const lastPointer = useRef(0);
  const offline = useRef(false);
  // The room refused an edit because the board is full, and has not stored it since.
  const unsaved = useRef(false);
  const awaitingSaved = useRef(false);
  // Elements the room has, or may have: a deletion of any other element is never sent, since
  // even a tombstone needs space on a full board.
  const stored = useRef(new Set<string>());
  const unconfirmed = useRef(new Set<string>()); // sent, and absent from every receipt so far
  const refused = useRef(false); // closed with 4413, and no init received since
  const wsUrl = `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/ws/${id}`;
  const collaborators = useRef(new Map<SocketId, Collaborator>());
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);
  const ws = useRef<ReturnType<typeof useWebSocket> | null>(null);
  // Publish committed handles before the socket's effects can deliver events.
  useLayoutEffect(() => {
    apiRef.current = api;
    window.excalidrawAPI = api; // handy for debugging from the console

    return () => {
      apiRef.current = null;
      window.excalidrawAPI = null;
    };
  }, [api]);
  const flash = (message: string) => apiRef.current?.setToast({ message, duration: 2500 });

  /** Excalidraw draws each collaborator's cursor, selection outline and avatar. */
  const setCollaborator = useCallback((peer: SocketId, patch: Partial<Collaborator> | null) => {
    const map = collaborators.current;

    if (patch) {
      map.set(peer, { ...map.get(peer), id: peer, socketId: peer, ...patch });
    } else {
      map.delete(peer);
    }

    apiRef.current?.updateScene({ collaborators: new Map(map) });
  }, []);

  const send = useCallback((m: ClientMessage) => {
    if (ws.current?.readyState === WebSocket.OPEN) {
      ws.current.send(JSON.stringify(m));
    }
  }, []);

  const sendPresence = useCallback(
    (force = false) => {
      const a = apiRef.current;

      if (!a) {
        return;
      }

      const st = a.getAppState();

      const selection = Object.keys(st.selectedElementIds).filter(
        (key) => st.selectedElementIds[key],
      );

      const viewport = {
        x: Math.round(-st.scrollX),
        y: Math.round(-st.scrollY),
        width: Math.round(st.width / st.zoom.value),
        height: Math.round(st.height / st.zoom.value),
        zoom: st.zoom.value,
      };

      const focused = document.hasFocus();
      const username = displayName() || undefined;
      const sig = JSON.stringify([selection, focused, username]);

      if (!force && sig === lastPresence.current) {
        return;
      }

      lastPresence.current = sig;
      send({ type: "presence", selection, viewport, focused, username });
    },
    [send],
  );

  const setAgent = useCallback(
    (patch: Partial<Collaborator> | null) => setCollaborator(AGENT, patch),
    [setCollaborator],
  );

  const { heart, showFocus, handleRpc } = useCanvasAgent(apiRef, send, setAgent);
  const { uploadFiles, fetchFiles } = useCanvasFiles(apiRef, id, flash);

  const markUnsaved = (value: boolean) => {
    unsaved.current = value;
    setBoardFull(value);
  };

  useEffect(() => {
    if (!boardFull) {
      return;
    }

    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);

    return () => window.removeEventListener("beforeunload", warn);
  }, [boardFull]);

  // ---------- connection ----------
  const accessProbe = useRef<AbortController | null>(null);

  const cancelProbe = () => {
    accessProbe.current?.abort();
    accessProbe.current = null;
  };

  const recover = (reason: string) => {
    cancelProbe();
    receivedInit.current = false;
    api?.setToast(null);
    markUnsaved(false); // the closed banner has its own download
    setClosedReason(reason || "Sign in again");
  };

  // Browsers hide the upgrade response. PartySocket can also turn an error
  // into a synthetic 1000 close before Chromium delivers its 1006.
  const checkAccess = () => {
    if (accessProbe.current || closedReason) {
      return;
    }

    const probe = new AbortController();
    accessProbe.current = probe;

    void fetch(`/api/d/${id}`, { signal: probe.signal, cache: "no-store" })
      .then((response) => {
        if (!probe.signal.aborted && (response.status === 401 || response.status === 403)) {
          ws.current?.close();
          recover("Sign in again");
        }

        return response.body?.cancel();
      })
      .finally(() => {
        if (accessProbe.current === probe) {
          accessProbe.current = null;
        }
      })
      .catch(() => {
        // Offline or superseded by a new connection. Leave backoff to PartySocket.
      });
  };

  // partysocket reconnects with backoff; messages sent while offline are dropped (not
  // queued) because the room re-sends a full init and flush() re-diffs on reconnect.
  const socket = useWebSocket(wsUrl, undefined, {
    enabled: !!api && !closedReason,
    maxEnqueuedMessages: 0,
    shouldReconnectOnClose: (event) => event.code !== FINAL_CLOSE,
    onError: checkAccess,
    onOpen: () => {
      cancelProbe();
      // Sending before init would replay the same edit when init resets synced.
      receivedInit.current = false;
      awaitingSaved.current = false;

      if (offline.current) {
        api?.setToast(null);
      }

      offline.current = false;
      sendPresence(true);
    },
    onClose: (event) => {
      // Peers re-announce themselves on reconnect.
      collaborators.current.clear();
      api?.updateScene({ collaborators: new Map() });

      if (event.code === FINAL_CLOSE) {
        recover(event.reason);

        return;
      }

      if (event.code === 1006) {
        checkAccess();
      }

      // A toast cannot hold a button and is cleared on every reconnect, so the canvas
      // shows this one as a notice.
      if (event.code === ROOM_CLOSE.elementLimit.code) {
        markUnsaved(true);
        refused.current = true;

        return;
      }

      if (offline.current) {
        return;
      }

      offline.current = true;
      api?.setToast({ message: "Offline, reconnecting…", duration: Infinity });
    },
    onMessage: (ev) => {
      if (!api) {
        return;
      }

      const msg: ServerMessage = serverMessageSchema.parse(JSON.parse(z.string().parse(ev.data)));

      if (msg.type === "init") {
        setName(msg.name);
        remember({ id, name: msg.name });
        const remote = restoreWireElements(msg.elements);
        const local = api.getSceneElementsIncludingDeleted();
        const merged = local.length ? reconcileElements(local, remote, api.getAppState()) : remote;

        // Init is the authoritative receipt: frames sent before a disconnect
        // may never have reached storage, including IDs absent from this scene.
        synced.current.clear();

        for (const e of msg.elements) {
          synced.current.set(e.id, e.version);
          stored.current.add(e.id);
        }

        // Every connection resends all unconfirmed elements, and the room takes nothing more
        // from a connection it refused. So after a refusal, an element missing here was not
        // stored. After any other disconnect it may still be, so its deletion must be sent.
        if (refused.current) {
          refused.current = false;
          unconfirmed.current.clear();
        }

        api.updateScene({ elements: merged, captureUpdate: CaptureUpdateAction.NEVER });
        fetchFiles();

        // Fitting an empty board would zoom to Excalidraw's 3000% maximum.
        if (!local.length && msg.elements.some((e) => !e.isDeleted)) {
          api.setViewport({
            target: api.getSceneElements(),
            fit: "contain",
            animation: false,
            offsets: { ui: { padding: 48 } },
          });
        }

        setLoaded(true);
        receivedInit.current = true;
        // Push anything drawn while offline or waiting for init.
        scheduleSend();
      } else if (msg.type === "rename") {
        setName(msg.name);
        remember({ id, name: msg.name });
      } else if (msg.type === "update") {
        // Like init: agent-built elements may lack fields Excalidraw fills in on restore.
        const merged = reconcileElements(
          api.getSceneElementsIncludingDeleted(),
          restoreWireElements(msg.elements),
          api.getAppState(),
        );

        for (const e of msg.elements) {
          synced.current.set(e.id, Math.max(e.version, synced.current.get(e.id) ?? 0));
          stored.current.add(e.id);
        }

        api.updateScene({ elements: merged, captureUpdate: CaptureUpdateAction.NEVER });
        fetchFiles();

        if (msg.origin === "agent") {
          flash(
            `Agent updated ${msg.elements.length} element${msg.elements.length === 1 ? "" : "s"}`,
          );
          const changedIds = new Set(msg.elements.map((e) => e.id));

          const changed = merged.filter(
            (e) =>
              changedIds.has(e.id) &&
              !e.isDeleted &&
              !e.customData?.componentPart &&
              !e.customData?.componentLabel,
          );

          const components = changed.filter(
            (e) =>
              !["frame", "arrow", "line"].includes(e.type) && !(e.type === "text" && e.containerId),
          );

          // Prefer actual components over an enlarged frame or a rerouted long connection.
          const targets = components.length ? components : changed;

          const removed = msg.elements.filter(
            (e) =>
              e.isDeleted &&
              !elementAttribute(e, "customData")?.componentPart &&
              !elementAttribute(e, "customData")?.componentLabel &&
              e.type !== "text",
          );

          void showFocus(
            targets.length
              ? targets
              : restoreWireElements(removed.map((e) => ({ ...e, isDeleted: false }))),
            "focus",
          ).catch((failure) => flash(errorMessage(failure)));
        }
      } else if (msg.type === "saved") {
        markUnsaved(false);
      } else if (msg.type === "rpc") {
        handleRpc(msg).catch((failure) => flash(errorMessage(failure)));
      } else if (msg.type === "peers") {
        setPeers(msg.count);
      } else if (msg.type === "collaborator") {
        const { id: peer, selection, username, pointer, button } = msg;
        const update: CollaboratorUpdate = {};

        if (selection) {
          update.username = username;
          update.selectedElementIds = Object.fromEntries(selection.map((e) => [e, true]));
        }

        if (pointer) {
          update.pointer = pointer;
          update.button = button;
        }

        setCollaborator(socketId(peer), update);
      } else if (msg.type === "collaborator_left") {
        setCollaborator(socketId(msg.id), null);
      }
    },
  });

  useLayoutEffect(() => {
    ws.current = socket;

    return () => {
      cancelProbe();
      ws.current = null;
    };
  }, [socket]);

  // ---------- local changes → room ----------
  const flush = () => {
    pendingSend.current = null;
    const a = apiRef.current;

    if (!a || !receivedInit.current || ws.current?.readyState !== WebSocket.OPEN) {
      return;
    }

    uploadFiles();
    const changed: El[] = [];

    for (const e of a.getSceneElementsIncludingDeleted()) {
      // A click with a drawing tool leaves a zero-size element; send it once it has a size.
      if (!e.isDeleted && isInvisiblySmallElement(e)) {
        continue;
      }

      if (e.isDeleted && !stored.current.has(e.id) && !unconfirmed.current.has(e.id)) {
        continue;
      }

      if (e.version > (synced.current.get(e.id) ?? 0)) {
        changed.push(e);
        unconfirmed.current.add(e.id);
        synced.current.set(e.id, e.version);
      }
    }

    if (changed.length) {
      send({ type: "update", elements: changed, confirm: unsaved.current || undefined });
      awaitingSaved.current = unsaved.current;
    } else if (unsaved.current && !awaitingSaved.current) {
      markUnsaved(false); // init already held every local change
    }
  };

  const scheduleSend = () => {
    pendingSend.current ??= window.setTimeout(flush, 60);
  };

  useEffect(() => {
    const onFocus = () => sendPresence(true);
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onFocus);
    document.addEventListener("visibilitychange", onFocus);

    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [sendPresence]);

  const onPointerUpdate: NonNullable<ExcalidrawProps["onPointerUpdate"]> = ({
    pointer,
    button,
  }) => {
    const now = performance.now();

    if (now - lastPointer.current < 40) {
      return;
    }

    lastPointer.current = now;
    send({
      type: "pointer",
      pointer: { x: pointer.x, y: pointer.y, tool: pointer.tool },
      button,
    });
  };

  return {
    api,
    setApi,
    name,
    setName,
    loaded,
    closedReason,
    boardFull,
    peers,
    heart,
    sendPresence,
    scheduleSend,
    onPointerUpdate,
    flash,
  };
}
