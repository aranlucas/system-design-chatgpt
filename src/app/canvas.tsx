import { isApiFailure } from "./validation.ts";
import { z } from "zod/mini";
import { errorMessage } from "../shared/errors.ts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { getJson } from "./queries.ts";
import {
  CommandPalette,
  DefaultSidebar,
  Excalidraw,
  Footer,
  LiveCollaborationTrigger,
  MainMenu,
  serializeAsJSON,
  Sidebar,
  WelcomeScreen,
} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { useEffect, useRef, useState } from "react";
import { useCanvasRoom } from "./use-canvas-room.ts";
import { apiErrorMessage } from "./api-error.ts";
import { CopyRow } from "./copy-row.tsx";
import { embeddedHostOrigin, isEmbeddedHostMessage } from "../shared/embedded-canvas.ts";
import { displayName, linkFor, remember, setDisplayName, setupCommands } from "./local.ts";

const snapshotsSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    kind: z.enum(["auto", "named"]),
    createdAt: z.number(),
    elements: z.number(),
  }),
);

interface CanvasProps {
  id: string;
}

const renameResultSchema = z.object({ name: z.string() });

interface SharePanelProps {
  link: string;
  copy: (text: string, what: string) => void;
  onName: () => void;
}

interface RenamePanelProps {
  name: string;
  id: string;
  onRenamed: (name: string) => void;
}

interface VersionsPanelProps {
  id: string;
  flash: (m: string) => void;
}

interface Snapshot {
  id: string;
  name: string;
  kind: "auto" | "named";
  createdAt: number;
  elements: number;
}

const icon = (d: string) => (
  <svg
    viewBox="0 0 24 24"
    width="20"
    height="20"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.75"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    <path d={d} />
  </svg>
);

const historyIcon = icon("M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5M12 7v5l3 3");

const shareIcon = icon(
  "M18 8a3 3 0 1 0-3-3M6 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zm12 7a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM8.6 13.5l6.8 4M15.4 6.5l-6.8 4",
);

const libraryIcon = icon("M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z");

function useEmbeddedCanvas(api: ExcalidrawImperativeAPI | null) {
  const embeddedOrigin = embeddedHostOrigin(location.search);
  useEffect(() => {
    if (!embeddedOrigin || !api) {
      return;
    }

    const receiveTheme = (event: MessageEvent<unknown>) => {
      if (
        event.source !== window.parent ||
        event.origin !== embeddedOrigin ||
        !isEmbeddedHostMessage(event.data)
      ) {
        return;
      }

      api.updateScene({ appState: { theme: event.data.theme } });
    };

    window.addEventListener("message", receiveTheme);
    window.parent.postMessage({ type: "system-design.ready" }, embeddedOrigin);

    return () => window.removeEventListener("message", receiveTheme);
  }, [api, embeddedOrigin]);

  const openAllDiagrams = () => {
    if (embeddedOrigin) {
      window.parent.postMessage({ type: "system-design.library" }, embeddedOrigin);
    } else {
      location.assign("/");
    }
  };

  const attachSelection = () => {
    if (!embeddedOrigin || !api) {
      return;
    }

    const { selectedElementIds: selection } = api.getAppState();
    const selectedElementIds = Object.keys(selection).filter((elementId) => selection[elementId]);

    window.parent.postMessage(
      { type: "system-design.context", selectedElementIds },
      embeddedOrigin,
    );
  };

  return { embeddedOrigin, openAllDiagrams, attachSelection };
}

async function tidyDiagram(
  editor: ExcalidrawImperativeAPI | null,
  id: string,
  flash: (message: string) => void,
) {
  // With a selection, tidy only the frames it touches (null = the top level).
  const selected = editor?.getAppState().selectedElementIds ?? {};

  const frames = [
    ...new Set(
      (editor?.getSceneElements() ?? [])
        .filter((e) => selected[e.id])
        .map((e) => (e.type === "frame" ? e.id : e.frameId)),
    ),
  ];

  const r = await fetch(`/api/d/${id}/tidy`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ frames }),
  });

  const body: unknown = await r.json();

  if (!r.ok) {
    flash(
      `Tidy failed: ${apiErrorMessage(isApiFailure(body) ? body : {}, "Could not tidy the diagram.")}`,
    );

    return;
  }

  const d = tidyResultSchema.parse(body);
  const where = frames.length ? "Selection" : "Diagram";
  flash(
    d.changed
      ? `${where} tidied: ${tidySummary(d)}. Undo in Versions.`
      : `${where} is already tidy`,
  );
}

export function Canvas({ id }: CanvasProps) {
  const {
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
  } = useCanvasRoom(id);

  const { embeddedOrigin, openAllDiagrams, attachSelection } = useEmbeddedCanvas(api);
  const libraryRequested = useRef(false);

  const loadLibrary = async () => {
    if (!api || libraryRequested.current) {
      return;
    }

    libraryRequested.current = true;

    try {
      await api.updateLibrary({
        libraryItems: import("./library.ts").then(({ componentLibrary }) => componentLibrary()),
        merge: true,
        defaultStatus: "published",
      });
    } catch {
      libraryRequested.current = false;
      flash("Could not load components. Close and reopen the library to retry.");
    }
  };

  // Share and Versions are tabs in Excalidraw's default sidebar, next to the library.
  const open = (tab: "share" | "versions" | "library") =>
    api?.toggleSidebar({ name: "default", tab, force: true });

  const openRename = () => api?.toggleSidebar({ name: "rename", force: true });

  const tidy = () => tidyDiagram(api, id, flash);
  const diagramLink = linkFor(id);

  const downloadCopy = () => {
    if (!api) {
      return;
    }

    const scene = serializeAsJSON(
      api.getSceneElements(),
      api.getAppState(),
      api.getFiles(),
      "local",
    );

    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([scene], { type: "application/json" }));
    link.download = id + ".excalidraw";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  };

  const copy = (text: string, what: string) => {
    navigator.clipboard
      .writeText(text)
      .then(() => flash(`${what} copied`))
      .catch((failure) => flash(errorMessage(failure)));
  };

  const editor = (
    <div className="canvas-wrap" inert={Boolean(closedReason)}>
      {heart && (
        <output
          key={heart.startedAt}
          className="agent-heart"
          aria-label="Agent is drawing a heart"
          style={{ left: heart.x, top: heart.y }}
        >
          <svg viewBox="0 0 120 120" aria-hidden="true">
            <path
              pathLength="1"
              d="M60 98 C48 86 15 64 15 38 C15 10 47 8 60 32 C73 8 105 10 105 38 C105 64 72 86 60 98"
            />
          </svg>
        </output>
      )}
      <Excalidraw
        viewModeEnabled={closedReason ? true : undefined}
        onExcalidrawAPI={setApi}
        name={name}
        isCollaborating={peers > 1}
        UIOptions={{
          // The room is the source of truth; loading or clearing a local file would bypass it.
          canvasActions: { loadScene: false, saveToActiveFile: false, clearCanvas: false },
        }}
        onChange={() => {
          scheduleSend();
          sendPresence();
        }}
        onPointerDown={() => sendPresence()}
        onPointerUpdate={onPointerUpdate}
        renderTopRightUI={() => (
          <LiveCollaborationTrigger isCollaborating={peers > 1} onSelect={() => open("share")} />
        )}
      >
        {boardFull && (
          <div className="board-full">
            <output>Diagram is full. Your latest changes are not saved. Reconnecting…</output>
            <button type="button" className="sidebar-trigger" onClick={downloadCopy}>
              Download local copy
            </button>
          </div>
        )}
        <MainMenu>
          <MainMenu.Group title={name}>
            <MainMenu.Item onSelect={openRename}>Rename diagram</MainMenu.Item>
            <MainMenu.Item
              onSelect={() => {
                tidy().catch((failure) => flash(errorMessage(failure)));
              }}
            >
              Tidy layout
            </MainMenu.Item>
            <MainMenu.Item onSelect={() => open("versions")}>Versions</MainMenu.Item>
            <MainMenu.Item onSelect={() => open("share")}>Connect agent</MainMenu.Item>
            {embeddedOrigin && (
              <MainMenu.Item onSelect={attachSelection}>Use selection in chat</MainMenu.Item>
            )}
            {embeddedOrigin ? (
              <MainMenu.Item onSelect={openAllDiagrams}>All diagrams</MainMenu.Item>
            ) : (
              <MainMenu.ItemLink href="/">All diagrams</MainMenu.ItemLink>
            )}
          </MainMenu.Group>
          <MainMenu.Separator />
          <MainMenu.DefaultItems.CommandPalette className="highlighted" />
          <MainMenu.DefaultItems.SaveAsImage />
          <MainMenu.DefaultItems.Export />
          <MainMenu.DefaultItems.SearchMenu />
          <MainMenu.DefaultItems.Help />
          <MainMenu.Separator />
          <MainMenu.DefaultItems.ToggleTheme allowSystemTheme={false} />
          <MainMenu.DefaultItems.ChangeCanvasBackground />
        </MainMenu>
        {/* Excalidraw doesn't mount the palette itself; the menu item and Cmd+/ only open it. */}
        <CommandPalette
          customCommandPaletteItems={[
            { label: "Rename diagram", category: "App", perform: openRename },
            {
              label: "Tidy layout",
              category: "App",
              keywords: ["overlap", "align"],
              perform: () => {
                tidy().catch((failure) => flash(errorMessage(failure)));
              },
            },
            {
              label: "Versions",
              category: "App",
              icon: historyIcon,
              keywords: ["history", "restore", "undo"],
              perform: () => open("versions"),
            },
            {
              label: "Connect agent",
              category: "App",
              icon: shareIcon,
              keywords: ["link", "mcp", "agent"],
              perform: () => open("share"),
            },
            {
              label: "Component library",
              category: "Library",
              icon: libraryIcon,
              perform: () => open("library"),
            },
            { label: "All diagrams", category: "Links", perform: openAllDiagrams },
          ]}
        />
        {/* Mounted after the room's first sync so it never flashes over a non-empty board. */}
        {loaded && (
          <WelcomeScreen>
            <WelcomeScreen.Hints.MenuHint />
            <WelcomeScreen.Hints.ToolbarHint />
            <WelcomeScreen.Hints.HelpHint />
            <WelcomeScreen.Center>
              <WelcomeScreen.Center.Logo>
                <img src="/icons/system-design-128.png" alt="" width="64" height="64" />
              </WelcomeScreen.Center.Logo>
              <WelcomeScreen.Center.Heading>
                Sketch your system, or ask your agent to.
              </WelcomeScreen.Center.Heading>
              <WelcomeScreen.Center.Menu>
                <WelcomeScreen.Center.MenuItem icon={shareIcon} onSelect={() => open("share")}>
                  Connect your agent
                </WelcomeScreen.Center.MenuItem>
                <WelcomeScreen.Center.MenuItem icon={libraryIcon} onSelect={() => open("library")}>
                  Component library
                </WelcomeScreen.Center.MenuItem>
                {embeddedOrigin ? (
                  <WelcomeScreen.Center.MenuItem onSelect={openAllDiagrams}>
                    All diagrams
                  </WelcomeScreen.Center.MenuItem>
                ) : (
                  <WelcomeScreen.Center.MenuItemLink href="/">
                    All diagrams
                  </WelcomeScreen.Center.MenuItemLink>
                )}
                <WelcomeScreen.Center.MenuItemHelp />
              </WelcomeScreen.Center.Menu>
            </WelcomeScreen.Center>
          </WelcomeScreen>
        )}
        {/* Excalidraw only renders <Footer> on desktop; the menu above covers mobile. */}
        <Footer>
          <div className="footbar">
            <Sidebar.Trigger name="rename" title="Rename diagram" className="title">
              {name} ✎
            </Sidebar.Trigger>
            <button
              type="button"
              className="sidebar-trigger"
              onClick={() => {
                tidy().catch((failure) => flash(errorMessage(failure)));
              }}
              title="Fix overlaps, alignment and frames; only the selected frames when something is selected (undo via Versions)"
            >
              Tidy
            </button>
            <Sidebar.Trigger name="default" tab="versions" title="Versions">
              Versions
            </Sidebar.Trigger>
          </div>
        </Footer>
        <Sidebar name="rename">
          <Sidebar.Header>Rename diagram</Sidebar.Header>
          <RenamePanel
            name={name}
            id={id}
            onRenamed={(newName) => {
              setName(newName);
              remember({ id, name: newName });
              api?.toggleSidebar({ name: "rename", force: false });
              flash("Diagram renamed");
            }}
          />
        </Sidebar>
        <DefaultSidebar
          onStateChange={(state) => {
            if (state && (state.tab ?? "library") === "library") {
              loadLibrary().catch((failure) => flash(errorMessage(failure)));
            }
          }}
        >
          <DefaultSidebar.TabTriggers>
            <Sidebar.TabTrigger tab="versions" title="Versions">
              {historyIcon}
            </Sidebar.TabTrigger>
            <Sidebar.TabTrigger tab="share" title="Connect">
              {shareIcon}
            </Sidebar.TabTrigger>
          </DefaultSidebar.TabTriggers>
          <Sidebar.Tab tab="versions">
            <VersionsPanel id={id} flash={flash} />
          </Sidebar.Tab>
          <Sidebar.Tab tab="share">
            <SharePanel link={diagramLink} copy={copy} onName={() => sendPresence(true)} />
          </Sidebar.Tab>
        </DefaultSidebar>
      </Excalidraw>
    </div>
  );

  return (
    <>
      {closedReason && (
        <div role="alert" className="canvas-closed">
          <span>
            {closedReason === "Sign in again" ? "Your editor session ended." : closedReason + "."}{" "}
            Read-only. Download any unsaved changes before reopening.
          </span>
          <button type="button" onClick={downloadCopy}>
            Download local copy
          </button>
          {closedReason === "Sign in again" &&
            (embeddedOrigin && window.parent !== window ? (
              <button
                type="button"
                onClick={() =>
                  window.parent.postMessage({ type: "system-design.reopen" }, embeddedOrigin)
                }
              >
                Reopen diagram
              </button>
            ) : (
              <a
                href={"/api/auth/login?returnTo=" + encodeURIComponent("/d/" + id)}
                target="_blank"
                rel="noopener noreferrer"
              >
                Sign in again
              </a>
            ))}
        </div>
      )}
      {editor}
    </>
  );
}

function SharePanel({ link, copy, onName }: SharePanelProps) {
  const [me, setMe] = useState(displayName);

  return (
    <div className="sd-panel">
      <h3>Connect</h3>
      <p className="muted">Only the signed-in owner can open this diagram URL.</p>
      <div className="row">
        <code className="cmd">{link}</code>
        <button type="button" onClick={() => copy(link, "Link")}>
          Copy
        </button>
      </div>
      <label htmlFor="display-name">Your name (shown on your cursor)</label>
      <input
        id="display-name"
        value={me}
        maxLength={40}
        placeholder="e.g. Interviewer"
        onChange={(event) => {
          setMe(event.target.value);
          setDisplayName(event.target.value);
          onName();
        }}
      />
      <p className="muted">Agent, one-time setup:</p>
      {setupCommands().map(({ client, cmd }) => (
        <CopyRow key={client} label={client} text={cmd} />
      ))}
      <p className="muted">Then tell the agent:</p>
      <div className="row">
        <code className="cmd">join {link}</code>
        <button
          type="button"
          onClick={() => copy(`Join my system design canvas: ${link}`, "Prompt")}
        >
          Copy
        </button>
      </div>
      <p className="muted">
        <a href="/">All diagrams →</a>
      </p>
    </div>
  );
}

function RenamePanel({ name, id, onRenamed }: RenamePanelProps) {
  const queryClient = useQueryClient();
  const [editedName, setEditedName] = useState<string | null>(null);
  const draft = editedName ?? name;

  const rename = useMutation({
    mutationFn: async (newName: string) => {
      const response = await fetch(`/api/d/${id}/rename`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: newName }),
      });

      const body: unknown = await response.json();

      if (!response.ok) {
        throw new Error(
          apiErrorMessage(isApiFailure(body) ? body : {}, "Could not rename the diagram."),
        );
      }

      return renameResultSchema.parse(body).name;
    },
    onSuccess: (newName) => {
      onRenamed(newName);

      return queryClient.invalidateQueries({ queryKey: ["diagrams"] });
    },
  });

  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  return (
    <form
      className="sd-panel"
      aria-label="Rename diagram"
      onSubmit={(event) => {
        event.preventDefault();

        if (draft.trim() && !rename.isPending) {
          rename.mutate(draft.trim());
        }
      }}
    >
      <label htmlFor="diagram-name">Diagram name</label>
      <input
        ref={input}
        id="diagram-name"
        value={draft}
        maxLength={120}
        required
        disabled={rename.isPending}
        onChange={(event) => setEditedName(event.target.value)}
      />
      {rename.error && <p aria-live="polite">{rename.error.message}</p>}
      <button type="submit" disabled={rename.isPending || !draft.trim()}>
        {rename.isPending ? "Saving…" : "Save name"}
      </button>
    </form>
  );
}

const tidyResultSchema = z.object({
  changed: z.optional(z.number()),
  aligned: z.optional(z.number()),
  spaced: z.optional(z.number()),
  separated: z.optional(z.number()),
  adopted: z.optional(z.number()),
  wrapped: z.optional(z.number()),
  bound: z.optional(z.number()),
  rerouted: z.optional(z.number()),
  framesFitted: z.optional(z.number()),
  framesMoved: z.optional(z.number()),
});

type TidyResult = z.infer<typeof tidyResultSchema>;

const TIDY_WORDS = {
  aligned: "aligned",
  spaced: "spaced",
  separated: "separated",
  adopted: "moved into frames",
  wrapped: "notes wrapped",
  bound: "arrow ends attached",
  rerouted: "arrows rerouted",
  framesFitted: "frames fitted",
  framesMoved: "frames moved",
};

/** "3 aligned · 2 separated · 1 frames moved", from the stats the server returns. */
function tidySummary(d: TidyResult) {
  const counts = new Map(Object.entries(d));

  const parts = Object.entries(TIDY_WORDS).flatMap(([key, word]) => {
    const count = counts.get(key);

    return count ? [`${count} ${word}`] : [];
  });

  return parts.join(" · ") || `${String(d.changed)} changes`;
}

type VersionPayload = { name: string } | { snapshotId: string };

type VersionChange = { path: string; body: VersionPayload };

function VersionsPanel({ id, flash }: VersionsPanelProps) {
  const queryClient = useQueryClient();
  const [label, setLabel] = useState("");

  const queryKey = ["snapshots", id];

  const snapshots = useQuery({
    queryKey,
    queryFn: ({ signal }) => getJson<Snapshot[]>(`/api/d/${id}/snapshots`, signal, isSnapshots),
  });

  const snaps = snapshots.data;

  const mutation = useMutation({
    mutationFn: async ({ path, body }: VersionChange) => {
      const response = await fetch(`/api/d/${id}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });

      const result: unknown = await response.json();

      if (!response.ok) {
        throw new Error(
          apiErrorMessage(isApiFailure(result) ? result : {}, "Could not save this change."),
        );
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey }),
    onError: (error) => flash(error.message),
  });

  const post = async (path: string, body: VersionPayload) => {
    try {
      await mutation.mutateAsync({ path, body });

      return true;
    } catch {
      return false;
    }
  };

  return (
    <div className="sd-panel">
      <h3>Versions</h3>
      <form
        className="row"
        onSubmit={(e) => {
          (async () => {
            e.preventDefault();

            if (!(await post("/snapshots", { name: label || "checkpoint" }))) {
              return;
            }

            setLabel("");
            flash("Saved version");
          })().catch((failure) => flash(errorMessage(failure)));
        }}
      >
        <label htmlFor="version-name">Version name</label>
        <input
          id="version-name"
          placeholder="Name this version"
          value={label}
          onChange={(e) => setLabel(e.target.value)}
        />
        <button type="submit" disabled={mutation.isPending}>
          Save
        </button>
      </form>
      <form
        className="row"
        onSubmit={(e) => {
          (async () => {
            e.preventDefault();
            const field = e.currentTarget.elements.namedItem("tpl");

            if (!(field instanceof HTMLInputElement)) {
              throw new TypeError("Template name field is missing");
            }

            const input = field.value.trim();

            if (!input) {
              return;
            }

            if (!(await post("/template", { name: input }))) {
              return;
            }

            flash("Saved as template");
            field.value = "";
          })().catch((failure) => flash(errorMessage(failure)));
        }}
      >
        <label htmlFor="template-name">Template name</label>
        <input id="template-name" name="tpl" placeholder="Save as template…" />
        <button type="submit" disabled={mutation.isPending}>
          Save
        </button>
      </form>
      <ul className="list snaps">
        {snapshots.isLoading && <li className="muted">Loading…</li>}
        {snapshots.error && <li role="alert">{snapshots.error.message}</li>}
        {snaps?.length === 0 && (
          <li className="muted">No versions yet. Claude&apos;s edits are auto-saved here first.</li>
        )}
        {snaps?.map((s) => (
          <li key={s.id}>
            <span className="snap">
              <span className="snap-name">{s.name}</span>
              <span className="muted">
                <span className={`tag ${s.kind}`}>{s.kind}</span>{" "}
                {new Date(s.createdAt).toLocaleTimeString()} · {s.elements} el
              </span>
            </span>
            <button
              type="button"
              disabled={mutation.isPending}
              onClick={() => {
                (async () => {
                  if (!(await post("/restore", { snapshotId: s.id }))) {
                    return;
                  }

                  flash(`Restored "${s.name}"`);
                })().catch((failure) => flash(errorMessage(failure)));
              }}
            >
              Restore
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function isSnapshots(value: unknown): value is Snapshot[] {
  return snapshotsSchema.safeParse(value).success;
}
