import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { Miniflare, Response as RuntimeResponse, type Request as RuntimeRequest } from "miniflare";
import { z } from "zod";
import { requiredTestValue } from "@test/helpers/required-test-value.ts";

const origin = "https://design.example";

const issuer = "https://auth.aranlucas.workers.dev/api/auth";

export const userInfoUrl = `${issuer}/oauth2/userinfo`;

export const redirectTarget = "https://auth.aranlucas.workers.dev/moved";

const profile = { sub: "subject123", name: "Test" };

const builtConfigSchema = z.object({
  name: z.string(),
  compatibilityDate: z.string(),
  compatibilityFlags: z.array(z.string()),
});

type Cookies = { headers: { getSetCookie: () => string[] } };

export function cookies(response: Cookies) {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

/**
 * Run a built Worker in workerd with its own compatibility date and flags. Shared
 * auth is replaced at the network, which leaves the runtime's fetch and redirect
 * handling in place.
 */
export async function startBuiltWorker(workerDirectory: string) {
  const keys = await generateKeyPair("RS256");
  const jwk = await exportJWK(keys.publicKey);
  const requests: string[] = [];
  let nonce = "";
  let userInfoRedirects = false;

  async function sharedAuth(request: RuntimeRequest) {
    requests.push(request.url);

    switch (request.url) {
      case `${issuer}/.well-known/openid-configuration`:
        return RuntimeResponse.json({
          issuer,
          authorization_endpoint: `${issuer}/oauth2/authorize`,
          token_endpoint: `${issuer}/oauth2/token`,
          userinfo_endpoint: `${issuer}/oauth2/userinfo`,
          jwks_uri: `${issuer}/jwks`,
        });
      case `${issuer}/jwks`:
        return RuntimeResponse.json({ keys: [jwk] });

      case `${issuer}/oauth2/token`:
        return RuntimeResponse.json({
          access_token: "upstream",
          token_type: "Bearer",
          scope: "openid profile email",
          id_token: await new SignJWT({ nonce })
            .setProtectedHeader({ alg: "RS256" })
            .setSubject(profile.sub)
            .setIssuer(issuer)
            .setAudience("client")
            .setIssuedAt()
            .setExpirationTime("5m")
            .sign(keys.privateKey),
        });

      case userInfoUrl:
        return userInfoRedirects
          ? new RuntimeResponse(null, { status: 302, headers: { Location: redirectTarget } })
          : RuntimeResponse.json(profile);
      // Following the redirect would find a valid profile and sign the user in.
      case redirectTarget:
        return RuntimeResponse.json(profile);
      default:
        return new RuntimeResponse(null, { status: 404 });
    }
  }

  const bundle = join(workerDirectory, "bundle");

  const modules = Object.fromEntries(
    readdirSync(bundle, { recursive: true, encoding: "utf8" })
      .filter((path) => path.endsWith(".js"))
      .map((path) => [
        path,
        { type: "esm" as const, contents: readFileSync(join(bundle, path), "utf8") },
      ]),
  );

  const builtConfig = builtConfigSchema.parse(
    JSON.parse(readFileSync(join(workerDirectory, "worker.config.json"), "utf8")),
  );

  const runtime = new Miniflare({
    workers: [
      {
        config: {
          ...builtConfig,
          manifest: { mainModule: "index.js", modules },
          exports: { DiagramRoom: { type: "durable-object", storage: "sqlite" } },
          env: {
            DB: { type: "d1", id: "test" },
            OAUTH_KV: { type: "kv", id: "test" },
            AUTH_CLIENT_ID: { type: "text", value: "client" },
            AUTH_CLIENT_SECRET: { type: "text", value: "secret" },
            BETTER_AUTH_SECRET: { type: "text", value: crypto.randomUUID() },
          },
        },
        dev: { outboundService: { type: "fetcher", handler: sharedAuth } },
      },
    ],
  });

  const db = await runtime.getD1Database("DB");

  const statements = readFileSync("migrations/0001-auth.sql", "utf8")
    .split(";")
    .filter((sql) => sql.trim());

  await db.batch(statements.map((sql) => db.prepare(sql)));

  function call(path: string, cookie = "") {
    return runtime.dispatchFetch(origin + path, { headers: { cookie }, redirect: "manual" });
  }

  return {
    call,
    requests,
    dispose: () => runtime.dispose(),
    redirectUserInfo: () => {
      userInfoRedirects = true;
    },
    /** Sign in as a browser would, and return the callback's response. */
    signIn: async () => {
      const start = await call("/api/auth/login");
      const authorize = new URL(requiredTestValue(start.headers.get("location")));
      nonce = requiredTestValue(authorize.searchParams.get("nonce"));
      const state = requiredTestValue(authorize.searchParams.get("state"));

      return call(`/api/auth/callback/sidequest?code=test&state=${state}`, cookies(start));
    },
  };
}
