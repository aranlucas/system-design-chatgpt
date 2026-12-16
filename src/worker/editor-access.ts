import { parse } from "hono/utils/cookie";
import { sha256, ownsDiagram } from "./store.ts";
import { browserIdentity } from "./shared-auth.ts";
import type { McpPrincipal } from "./principal.ts";

export type EditorAccess = { kind: "browser" | "embed"; sub: string; id: string };

type Grant = { sub: string; grant_id: string; resource: string };

const lifetime = 900;

const cookieName = (id: string) => "__Host-editor-" + id;

export async function editorTicket(env: Env, diagram: string, principal: McpPrincipal) {
  const ticket = crypto.randomUUID();
  const now = Date.now();
  const expires = Math.min(now + lifetime * 1000, (principal.expiresAt ?? Infinity) * 1000);
  await env.DB.prepare(
    "DELETE FROM editor_sessions WHERE expires <= ? OR (ticket_until > 0 AND ticket_until <= ?)",
  )
    .bind(now, now)
    .run();
  await env.DB.prepare("INSERT INTO editor_sessions VALUES (?, ?, ?, ?, ?, ?, ?)")
    .bind(
      await sha256(ticket),
      diagram,
      principal.userId,
      principal.authorizationId,
      principal.resource,
      expires,
      now + 60000,
    )
    .run();

  return ticket;
}

async function activeEmbed(env: Env, diagram: string, id: string) {
  const row = await env.DB.prepare(
    "SELECT sub, grant_id, resource FROM editor_sessions WHERE digest = ? AND diagram_id = ? AND ticket_until = 0 AND expires > ?",
  )
    .bind(id, diagram, Date.now())
    .first<Grant>();

  if (!row) {
    return null;
  }

  const { eventAuthorizationActive } = await import("./oauth.ts");

  return (await eventAuthorizationActive(env, row.sub, row.grant_id, row.resource, true))
    ? row.sub
    : null;
}

export async function redeemTicket(env: Env, diagram: string, ticket: string, origin: string) {
  const secret = crypto.randomUUID();
  const id = await sha256(secret);
  const now = Date.now();

  // Only the first exchange can replace this ticket digest with a session digest.
  const row = await env.DB.prepare(
    "UPDATE editor_sessions SET digest = ?, ticket_until = 0 WHERE digest = ? AND diagram_id = ? AND resource = ? AND ticket_until > ? AND expires > ? RETURNING sub",
  )
    .bind(id, await sha256(ticket), diagram, origin + "/mcp", now, now)
    .first<Grant>();

  if (
    !row ||
    !(await ownsDiagram(env, diagram, row.sub)) ||
    !(await activeEmbed(env, diagram, id))
  ) {
    return new Response(null, { status: 403 });
  }

  return new Response(null, {
    status: 204,
    headers: {
      "Cache-Control": "no-store",
      "Set-Cookie": `${cookieName(diagram)}=${secret}; Path=/; Max-Age=${lifetime}; HttpOnly; Secure; SameSite=None; Partitioned`,
    },
  });
}

export async function editorIdentity(
  request: Request,
  env: Env,
  diagram: string,
): Promise<EditorAccess | null> {
  const cookie = parse(request.headers.get("Cookie") ?? "")[cookieName(diagram)];

  if (!cookie) {
    return browserIdentity(request, env);
  }

  const id = await sha256(cookie);
  const sub = await activeEmbed(env, diagram, id);

  return sub ? { kind: "embed", sub, id } : null;
}

export async function activeSocket(env: Env, diagram: string, access: EditorAccess) {
  if (access.kind === "embed") {
    return (
      (await activeEmbed(env, diagram, access.id)) === access.sub &&
      (await ownsDiagram(env, diagram, access.sub))
    );
  }

  const row = await env.DB.prepare(
    `SELECT s.id FROM session s JOIN account a ON a.userId = s.userId
     JOIN diagram_owners o ON o.user_id = a.accountId
     WHERE s.id = ? AND a.providerId = 'sidequest' AND a.accountId = ? AND o.diagram_id = ?
       AND julianday(s.expiresAt) > julianday(?)`,
  )
    .bind(access.id, access.sub, diagram, new Date().toISOString())
    .first();

  return Boolean(row);
}
