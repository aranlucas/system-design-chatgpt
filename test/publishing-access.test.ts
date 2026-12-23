import { session, authDatabase } from "@test/helpers/auth.ts";
import { promiseResult } from "@/shared/promise-result.ts";
import { requiredTestValue } from "@test/helpers/required-test-value.ts";
import { createdSchema, librarySchema } from "@test/helpers/response-schemas.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import worker from "@/worker/index.ts";
import { createDiagram, listTemplates, saveAsTemplate, ownedDiagram } from "@/worker/store.ts";
import { readBounded, takeBudget } from "@/worker/request-limits.ts";
import { makeEnv, testCtx, type TestEnv } from "@test/helpers/fakes.ts";

type Created = { id: string };

type Library = { items: Created[] };

function request(env: TestEnv, path: string, token?: string, init: RequestInit = {}) {
  return promiseResult(() => {
    const headers = new Headers(init.headers);
    headers.set("Origin", "https://design.example");

    if (token) {
      headers.set("Cookie", token);
    }

    return worker.fetch(
      new Request(`https://design.example${path}`, { ...init, headers }),
      env.env,
      testCtx(),
    );
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("public service access boundaries", () => {
  it.each([
    ["GET", ""],
    ["DELETE", ""],
    ["GET", "/files/picture"],
    ["PUT", "/files/picture"],
    ["POST", "/rename"],
    ["GET", "/snapshots"],
    ["POST", "/snapshots"],
    ["POST", "/restore"],
    ["POST", "/tidy"],
    ["POST", "/template"],
    ["GET", "socket"],
    ["DELETE", "socket"],
  ])("requires the owner for %s %s even with an old key", async (method, suffix) => {
    const env = makeEnv();
    const board = await createDiagram(env.env, "Private", undefined, "subject1");
    env.db.write(
      "INSERT INTO diagram_library (diagram_id, access_key) VALUES (?, ?)",
      board.id,
      "legacy",
    );
    const path = suffix === "socket" ? `/ws/${board.id}` : `/api/d/${board.id}${suffix}`;
    const url = path + "?k=legacy";
    const bob = session(env.env, "subject2");

    expect((await request(env, url, undefined, { method })).status).toBe(401);
    expect((await request(env, url, bob, { method })).status).toBe(403);
  });

  it("protects old and new canvas URLs and returns only to the clean local path", async () => {
    const env = makeEnv();
    const board = await createDiagram(env.env, "Private", undefined, "subject1");
    const path = `/d/${board.id}`;
    const old = path + "?k=secret&returnTo=https://other.example";
    const bob = session(env.env, "subject2");
    const alice = session(env.env, "subject1");
    env.env.ASSETS.fetch = () => Promise.resolve(new Response("editor"));

    expect((await request(env, "/api/templates")).status).toBe(401);

    await Promise.all(
      [path, old].map(async (url) => {
        const response = await request(env, url);
        expect(response.status).toBe(302);
        expect(response.headers.get("location")).toBe(
          "/api/auth/login?returnTo=" + encodeURIComponent(path),
        );
        expect((await request(env, url, bob)).status).toBe(403);
      }),
    );

    expect((await request(env, old, alice)).headers.get("location")).toBe(path);
    expect(await (await request(env, path, alice)).text()).toBe("editor");
  });

  it.each([
    "//other.example",
    "https://other.example",
    "/d/../other",
    String.raw`/\other.example`,
    "/d/board123?next=//other",
  ])("rejects unsafe login return path %s", async (target) => {
    const env = makeEnv();
    expect(
      (await request(env, "/api/auth/login?returnTo=" + encodeURIComponent(target))).status,
    ).toBe(400);
  });

  it("requires sign-in for creation and listing and isolates users' libraries", async () => {
    const env = makeEnv();
    const alice = session(env.env, "subject1");
    const bob = session(env.env, "subject2");
    expect((await request(env, "/api/diagrams")).status).toBe(401);
    expect(
      (
        await request(env, "/api/diagrams", undefined, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Anonymous" }),
        })
      ).status,
    ).toBe(401);

    const created = await request(env, "/api/diagrams", alice, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "Private" }),
    });

    const board = createdSchema.parse(await created.json()) satisfies Created;
    expect(created.status).toBe(200);

    const aliceLibrary = librarySchema.parse(
      await (await request(env, "/api/diagrams", alice)).json(),
    ) satisfies Library;

    const bobLibrary = librarySchema.parse(
      await (await request(env, "/api/diagrams", bob)).json(),
    ) satisfies Library;

    expect(aliceLibrary.items.map((item) => item.id)).toEqual([board.id]);
    expect(bobLibrary.items).toEqual([]);
    expect(board).not.toHaveProperty("key");
    expect(aliceLibrary.items[0]).not.toHaveProperty("key");
    expect((await request(env, `/api/d/${board.id}?k=old`, alice)).status).toBe(200);
  });

  it("keeps unowned legacy boards out of every authenticated library", async () => {
    const env = makeEnv();
    const legacy = await createDiagram(env.env, "Legacy");
    const token = session(env.env, "subject1");

    const library = librarySchema.parse(
      await (await request(env, "/api/diagrams", token)).json(),
    ) satisfies Library;

    expect(library.items).toEqual([]);
    expect(env.db.count("diagram_library", "diagram_id = ?", legacy.id)).toBe(0);
    expect(await ownedDiagram(env.env, legacy.id, "subject1")).toBeNull();
  });

  it("permanently erases board content and permits an owner to retry cleanup", async () => {
    const env = makeEnv();
    const token = session(env.env, "subject1");
    const board = await createDiagram(env.env, "Erase", "builtin:web-baseline", "subject1");
    await requiredTestValue(env.rooms.get(board.id)).snapshot("Private version");
    await env.bucket.put(`files/${board.id}/picture`, "private image");
    await env.bucket.put("files/other-board/picture", "keep");
    const deleted = await request(env, `/api/diagrams/${board.id}`, token, { method: "DELETE" });
    expect(deleted.status).toBe(204);
    expect(await ownedDiagram(env.env, board.id, "subject1")).toBeNull();
    expect(env.db.count("diagrams", "id = ?", board.id)).toBe(0);
    expect(env.db.count("snapshots", "diagram_id = ?", board.id)).toBe(0);
    expect([...env.bucket.objects.keys()].some((key) => key.includes(`/${board.id}/`))).toBe(false);
    expect(env.bucket.objects.has("files/other-board/picture")).toBe(true);
    expect(await requiredTestValue(env.rooms.get(board.id)).getRaw()).toEqual([]);
    expect(
      (await request(env, `/api/diagrams/${board.id}`, token, { method: "DELETE" })).status,
    ).toBe(204);
    await expect(
      requiredTestValue(env.rooms.get(board.id)).applyPatch([{ op: "add_node", label: "Revived" }]),
    ).rejects.toThrow("deleted");
  });

  it("does not disclose or clone another user's template and leaves no failed board", async () => {
    const env = makeEnv();
    const board = await createDiagram(env.env, "Source", undefined, "subject1");

    const template = await saveAsTemplate(
      env.env,
      board.id,
      "Private template",
      undefined,
      "subject1",
    );

    expect((await listTemplates(env.env, "subject1")).some((item) => item.id === template.id)).toBe(
      true,
    );
    expect((await listTemplates(env.env, "subject2")).some((item) => item.id === template.id)).toBe(
      false,
    );
    const before = env.db.count("diagrams");
    await expect(createDiagram(env.env, "Stolen", template.id, "subject2")).rejects.toThrow(
      "Template is not available",
    );
    await expect(
      saveAsTemplate(env.env, board.id, "Stolen", undefined, "subject2"),
    ).rejects.toThrow("Only the diagram owner");
    expect(env.db.count("diagrams")).toBe(before);
  });

  it("rejects cross-origin cookie mutations and expires browser sessions", async () => {
    const env = makeEnv();
    const token = session(env.env, "subject1");

    const crossOrigin = new Request("https://design.example/api/diagrams", {
      method: "POST",
      headers: {
        Origin: "https://evil.example",
        Cookie: token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "CSRF" }),
    });

    expect((await worker.fetch(crossOrigin, env.env, testCtx())).status).toBe(403);
    authDatabase(env.env).exec("UPDATE session SET expiresAt='2000-01-01T00:00:00Z'");
    expect((await request(env, "/api/diagrams", token)).status).toBe(401);
    expect(env.db.count("diagrams")).toBe(0);
  });

  it("serves the exact verification token and fails closed when it is unset", async () => {
    const env = makeEnv();
    expect((await request(env, "/.well-known/openai-apps-challenge")).status).toBe(404);
    env.env.OPENAI_APPS_CHALLENGE = "review-token";
    const response = await request(env, "/.well-known/openai-apps-challenge");
    expect(response.headers.get("Content-Type")).toContain("text/plain");
    expect(await response.text()).toBe("review-token");
  });
});

describe("bounded requests", () => {
  it("cancels chunked input as soon as it exceeds its allowance", async () => {
    const cancel = vi.fn();

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(5));
        controller.enqueue(new Uint8Array(5));
      },
      cancel,
    });

    await expect(readBounded(body, 8)).rejects.toThrow("too large");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("rejects oversized HTTP bodies before creating artifacts", async () => {
    const env = makeEnv();
    const token = session(env.env, "subject1");

    const response = await request(env, "/api/diagrams", token, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "x".repeat(1024 * 1024 + 1),
    });

    expect(response.status).toBe(413);
    expect(env.db.count("diagrams")).toBe(0);
  });

  it("reports the deployed revision without authentication", async () => {
    const response = await request(makeEnv(), "/api/version");
    expect(await response.json()).toEqual({ sha: "test-revision" });
  });

  it("enforces per-key budgets and resets them in the next window", async () => {
    const env = makeEnv();
    const now = vi.spyOn(Date, "now").mockReturnValue(120_000);

    try {
      await takeBudget(env.env, "alice", 1);
      await expect(takeBudget(env.env, "alice", 1)).rejects.toThrow("Too many requests");
      await takeBudget(env.env, "bob", 1);
      await expect(takeBudget(env.env, "alice", 1)).rejects.toThrow("Too many requests");
      now.mockReturnValue(180_000);
      await takeBudget(env.env, "carol", 1);
      expect(env.db.count("request_budgets", "key = ?", "bob")).toBe(0);
      await takeBudget(env.env, "alice", 1);
    } finally {
      now.mockRestore();
    }
  });
});
