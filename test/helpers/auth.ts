import { z } from "zod";
import { createHmac } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { strictFake } from "@test/helpers/strict-fake.ts";
import { promiseResult } from "@/shared/promise-result.ts";

const secret = crypto.randomUUID();

const databases = new WeakMap<Env, DatabaseSync>();

export function authDatabase(env: Env) {
  const existing = databases.get(env);

  if (existing) {
    return existing;
  }

  env.AUTH_CLIENT_ID = "client";
  env.AUTH_CLIENT_SECRET = "secret";
  env.BETTER_AUTH_SECRET = secret;
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync("migrations/0001-auth.sql", "utf8"));
  db.exec(readFileSync("migrations/0002-editor.sql", "utf8"));
  db.exec("CREATE TABLE diagram_owners(diagram_id TEXT PRIMARY KEY,user_id TEXT)");
  const app = env.DB;

  function prepare(sql: string, params: unknown[] = []): D1PreparedStatement {
    if (!/\b(user|account|session|verification|editor_sessions)\b/i.test(sql)) {
      return app.prepare(sql);
    }

    const stmt = db.prepare(sql);

    function rows() {
      return stmt.all(...z.array(z.union([z.number(), z.string(), z.null()])).parse(params));
    }

    return strictFake<D1PreparedStatement>({
      bind: (...values) => prepare(sql, values),
      run: <T>() =>
        promiseResult(() => {
          rows();

          return {
            success: true,
            results: [],
            meta: strictFake<D1Response["meta"]>({ changes: 1 }),
          } satisfies D1Result<T>;
        }),
      first: <T>(column?: string) =>
        promiseResult(() => {
          const row = rows()[0];

          // SAFETY: D1 callers select the column type, SQLite supplies the query result.
          return ((column ? row?.[column] : row) as T) ?? null;
        }),
      // SAFETY: Match D1's caller-selected row type for real SQLite query results.
      all: <T>() =>
        promiseResult(() => ({
          success: true,
          results: rows() as T[],
          meta: strictFake<D1Response["meta"]>({ changes: 1, last_row_id: 0 }),
        })),
    });
  }

  env.DB = strictFake<D1Database>({
    prepare,
    batch: (statements) => app.batch(statements),
    exec: () => {
      throw new Error("unexpected exec");
    },
  });

  databases.set(env, db);

  return db;
}

export function session(env: Env, sub: string, secure = true) {
  const db = authDatabase(env);
  const token = crypto.randomUUID();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES(?,?,?,?,?)").run(
    token,
    "Test",
    token + "@example.com",
    now,
    now,
  );
  db.prepare(
    "INSERT INTO account(id,userId,providerId,accountId,createdAt,updatedAt) VALUES(?,?,'sidequest',?,?,?)",
  ).run(token, token, sub, now, now);
  db.prepare(
    "INSERT INTO session(id,userId,token,expiresAt,createdAt,updatedAt) VALUES(?,?,?,?,?,?)",
  ).run(token, token, token, new Date(Date.now() + 60000).toISOString(), now, now);
  const signature = createHmac("sha256", secret).update(token).digest("base64");

  return (
    (secure ? "__Secure-" : "") +
    "better-auth.session_token=" +
    encodeURIComponent(token + "." + signature)
  );
}
