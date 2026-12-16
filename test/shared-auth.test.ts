import { readFileSync } from "node:fs";
import { z } from "zod";
import { authDatabase } from "@test/helpers/auth.ts";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, expect, it, vi } from "vitest";
import worker from "@/worker/index.ts";
import { makeEnv, testCtx } from "@test/helpers/fakes.ts";
import { requiredTestValue } from "@test/helpers/required-test-value.ts";

const origin = "https://design.example";

const expectedIssuer = "https://auth.aranlucas.workers.dev/api/auth";

const keys = generateKeyPair("RS256");

const callback = "/api/auth/callback/sidequest";

const scopes = "openid profile email";

afterEach(() => vi.unstubAllGlobals());

function cookies(response: Response) {
  return response.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
}

async function login(fault = "", mcp = false, loginPath = "/api/auth/login") {
  const { env } = makeEnv();
  const db = authDatabase(env);
  const issuer = fault === "discovery issuer" ? "https://issuer.example" : expectedIssuer;
  const alg = fault === "RS384" || fault === "ES256" ? fault : "RS256";
  const { publicKey, privateKey } = await (alg === "RS256" ? keys : generateKeyPair(alg));

  const userInfo = vi.fn(() =>
    Response.json({
      sub: fault === "profile mismatch" ? "subject456" : "subject123",
      name: "Test",
      picture: "https://design.example/avatar.png",
      email: fault === "no email" ? undefined : "test@example.com",
      email_verified: true,
    }),
  );

  let nonce = "";
  let challenge = "";
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);

    if (url.pathname === "/api/auth/.well-known/openid-configuration") {
      return Response.json({
        issuer,
        authorization_endpoint: issuer + "/oauth2/authorize",
        token_endpoint: issuer + "/oauth2/token",
        userinfo_endpoint: issuer + "/oauth2/userinfo",
        jwks_uri: issuer + "/jwks",
        id_token_signing_alg_values_supported: [alg],
      });
    }

    if (url.href === issuer + "/jwks") {
      return Response.json({ keys: [await exportJWK(publicKey)] });
    }

    if (url.href === issuer + "/oauth2/userinfo") {
      if (new Headers(init?.headers).get("authorization") !== "Bearer upstream") {
        return new Response(null, { status: 401 });
      }

      return userInfo();
    }

    if (url.href !== issuer + "/oauth2/token") {
      throw new Error("Unexpected fetch");
    }

    const body = new URLSearchParams(await new Response(init?.body).text());

    if (
      body.has("client_secret") ||
      new Headers(init?.headers).get("authorization") !== "Basic " + btoa("client:secret")
    ) {
      return Response.json({ error: "invalid_client" }, { status: 401 });
    }

    expect(body.get("grant_type")).toBe("authorization_code");
    expect(body.get("redirect_uri")).toBe(origin + callback);
    expect(
      Buffer.from(
        await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(body.get("code_verifier") ?? ""),
        ),
      ).toString("base64url"),
    ).toBe(challenge);

    const token = await new SignJWT({
      nonce: fault === "nonce" ? "wrong" : nonce,
      auth_time: Math.floor(Date.now() / 1000),
      acr: "urn:example:password",
      at_hash: Buffer.from(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode("upstream")),
      )
        .subarray(0, 16)
        .toString("base64url"),
    })
      .setProtectedHeader({ alg })
      .setSubject("subject123")
      .setIssuer(fault === "iss" ? "wrong" : issuer)
      .setAudience(fault === "aud" ? "wrong" : "client")
      .setIssuedAt()
      .setExpirationTime(fault === "expired" ? 1 : "5m")
      .sign(fault === "signature" ? (await generateKeyPair("RS256")).privateKey : privateKey);

    return Response.json({
      access_token: "upstream",
      token_type: "Bearer",
      scope: fault === "scope" ? "openid" : scopes,
      id_token: fault === "missing" ? undefined : token,
    });
  });

  function call(path: string, cookie = "", method = "GET") {
    return worker.fetch(
      new Request(origin + path, { method, headers: { cookie, origin } }),
      env,
      testCtx(),
    );
  }

  let destination = "/";

  if (mcp) {
    const redirect = "https://client.example/callback";

    const registration = await worker.fetch(
      new Request(origin + "/oauth/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Test",
          redirect_uris: [redirect],
          token_endpoint_auth_method: "none",
        }),
      }),
      env,
      testCtx(),
    );

    const client = z.object({ client_id: z.string() }).parse(await registration.json());

    const query = new URLSearchParams({
      client_id: client.client_id,
      redirect_uri: redirect,
      response_type: "code",
      code_challenge: "a".repeat(43),
      code_challenge_method: "S256",
      resource: origin + "/mcp",
      scope: "mcp:read",
      state: "client-state",
    });

    destination = "/authorize?" + query.toString();
  }

  const start = await call(mcp ? destination : loginPath);
  expect(start.status).toBe(302);
  const location = new URL(requiredTestValue(start.headers.get("location")));
  expect(location.searchParams.get("redirect_uri")).toBe(origin + callback);
  expect(location.searchParams.get("scope")).toBe(scopes);
  expect(location.searchParams.get("code_challenge_method")).toBe("S256");
  nonce = requiredTestValue(location.searchParams.get("nonce"));
  challenge = requiredTestValue(location.searchParams.get("code_challenge"));

  const path =
    callback + "?code=test&state=" + requiredTestValue(location.searchParams.get("state"));

  const finish = () => call(path, cookies(start));

  return { finish, call, path, db, destination, userInfo };
}

it("returns to the clean local diagram path after verified sign-in", async () => {
  const { finish } = await login("", false, "/api/auth/login?returnTo=%2Fd%2Fboard123");
  const response = await finish();
  expect(response.headers.get("location")).toBe("/d/board123");
});

it("binds PKCE to the browser, rejects replay and revokes the session on logout", async () => {
  const { finish, call, path, db, userInfo } = await login();
  expect(cookies(await call(path))).not.toContain("session_token=");
  const response = await finish();
  const cookie = cookies(response);
  expect(cookie).toContain("session_token=");
  expect(response.headers.get("set-cookie")).toContain("HttpOnly");
  expect(response.headers.get("set-cookie")).toContain("Secure");
  expect(userInfo).toHaveBeenCalledOnce();
  expect(db.prepare("SELECT name, email, image FROM user").get()).toEqual({
    image: "https://design.example/avatar.png",
    name: "Test",
    email: "test@example.com",
  });
  expect(db.prepare("SELECT accountId FROM account").get()?.accountId).toBe("subject123");
  expect(await (await call("/api/auth/session", cookie)).json()).toEqual({ signedIn: true });
  expect(cookies(await finish())).not.toContain("session_token=");
  expect((await call("/api/auth/logout", cookie, "POST")).status).toBe(204);
  expect(await (await call("/api/auth/session", cookie)).json()).toEqual({ signedIn: false });
});

it.each([
  "discovery issuer",
  "RS384",
  "ES256",
  "iss",
  "aud",
  "expired",
  "signature",
  "scope",
  "nonce",
])("rejects invalid ID token or scope (%s)", async (fault) => {
  const { finish, db, userInfo } = await login(fault);
  expect(cookies(await finish())).not.toContain("session_token=");
  expect(userInfo).not.toHaveBeenCalled();
  expect(db.prepare("SELECT * FROM session").all()).toHaveLength(0);
});

it("rejects a missing ID token before requesting a valid UserInfo profile", async () => {
  const { finish, db, userInfo } = await login("missing");
  expect(cookies(await finish())).not.toContain("session_token=");
  expect(userInfo).not.toHaveBeenCalled();
  expect(db.prepare("SELECT * FROM user").all()).toHaveLength(0);
  expect(db.prepare("SELECT * FROM session").all()).toHaveLength(0);
});

it("ignores a live legacy GitHub session", async () => {
  const { env } = makeEnv();

  const response = await worker.fetch(
    new Request(origin + "/api/diagrams", {
      headers: { cookie: "__Host-sdc-session=11111111-1111-1111-1111-111111111111" },
    }),
    env,
    testCtx(),
  );

  expect(response.status).toBe(401);
});

it("resumes the validated MCP request after shared login and still requires consent", async () => {
  const { finish, call, destination } = await login("", true);
  const response = await finish();
  expect(response.headers.get("location")).toBe(origin + destination);
  const consent = await call(destination, cookies(response));
  expect(consent.status).toBe(200);
  expect(await consent.text()).toContain('name="handle"');
});

it("rejects a UserInfo subject different from the verified ID token", async () => {
  const { finish, db, userInfo } = await login("profile mismatch");
  expect(cookies(await finish())).not.toContain("session_token=");
  expect(userInfo).toHaveBeenCalledOnce();
  expect(db.prepare("SELECT * FROM user").all()).toHaveLength(0);
  expect(db.prepare("SELECT * FROM session").all()).toHaveLength(0);
});

it("uses a subject-based placeholder when UserInfo omits email", async () => {
  const { finish, db } = await login("no email");
  expect(cookies(await finish())).toContain("session_token=");
  expect(db.prepare("SELECT email, emailVerified FROM user").get()).toEqual({
    email: "subject123@users.sidequest.invalid",
    emailVerified: 0,
  });
});

it("rejects client_secret_post for an operator-created client", async () => {
  await login();

  const response = await fetch(expectedIssuer + "/oauth2/token", {
    method: "POST",
    body: new URLSearchParams({
      client_id: "client",
      client_secret: "secret",
      grant_type: "authorization_code",
      code: "test",
    }),
  });

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "invalid_client" });
});

it("documents only HTTPS web callbacks on non-loopback hosts", () => {
  const guide = readFileSync("docs/setup.md", "utf8");
  const callbacks = guide.split("`").filter((value) => value.endsWith(callback));
  expect(callbacks).toHaveLength(3);

  for (const value of callbacks) {
    const url = new URL(value);
    expect(url.protocol).toBe("https:");
    expect(url.hostname).not.toMatch(/(^localhost\.*$|^127\.|^\[::1\]$|\.localhost$)/);
    expect(url.pathname).toBe(callback);
    expect(url.username + url.password + url.hash + url.search).toBe("");
  }
});
