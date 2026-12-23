import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import type { SQLiteD1 } from "@test/helpers/sqlite-d1.ts";
import { requiredTestValue } from "@test/helpers/required-test-value.ts";

const secret = crypto.randomUUID();

const databases = new WeakMap<Env, SQLiteD1>();

const migrations = ["migrations/0001-auth.sql", "migrations/0002-editor.sql"].map((path) =>
  readFileSync(path, "utf8"),
);

/** Create the tables an operator applies by hand, beside the ones the Worker creates. */
export function addAuthTables(env: Env, db: SQLiteD1) {
  for (const migration of migrations) {
    db.sql.exec(migration);
  }

  databases.set(env, db);
}

/** Configure shared auth, which is unavailable by default, and return its database. */
export function authDatabase(env: Env) {
  env.AUTH_CLIENT_ID = "client";
  env.AUTH_CLIENT_SECRET = "secret";
  env.BETTER_AUTH_SECRET = secret;

  return requiredTestValue(databases.get(env)).sql;
}

/** Store a session for a shared-auth subject, reusing the subject's account if it has one. */
function storeSession(env: Env, sub: string, id: string, expiresAt: string) {
  const db = requiredTestValue(databases.get(env)).sql;
  const now = new Date().toISOString();
  db.prepare("INSERT OR IGNORE INTO user(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)").run(
    sub,
    "Test",
    sub + "@example.com",
    now,
    now,
  );
  db.prepare(
    "INSERT OR IGNORE INTO account(id,userId,providerId,accountId,createdAt,updatedAt) VALUES(?,?,'sidequest',?,?,?)",
  ).run(sub, sub, sub, now, now);
  db.prepare(
    "INSERT OR IGNORE INTO session(id,userId,token,expiresAt,createdAt,updatedAt) VALUES(?,?,?,?,?,?)",
  ).run(id, sub, id, expiresAt, now, now);
}

/** Authorize the default `makeWs()` tab: its session exists and its subject owns the board. */
export function authorizeTabs(env: Env, diagramId: string) {
  storeSession(env, "subject1", "unit-session", "2100-01-01T00:00:00.000Z");
  requiredTestValue(databases.get(env))
    .sql.prepare("INSERT OR IGNORE INTO diagram_owners (diagram_id, user_id) VALUES (?, ?)")
    .run(diagramId, "subject1");
}

export function session(env: Env, sub: string, secure = true) {
  authDatabase(env);
  const token = crypto.randomUUID();
  storeSession(env, sub, token, new Date(Date.now() + 60000).toISOString());
  const signature = createHmac("sha256", secret).update(token).digest("base64");

  return (
    (secure ? "__Secure-" : "") +
    "better-auth.session_token=" +
    encodeURIComponent(token + "." + signature)
  );
}
