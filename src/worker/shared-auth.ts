import { decodeJwt, decodeProtectedHeader } from "jose";
import { z } from "zod";
import { betterAuth } from "better-auth";
import { genericOAuth } from "better-auth/plugins";
import { HTTPException } from "hono/http-exception";

const providerId = "sidequest";

const issuer = "https://auth.aranlucas.workers.dev/api/auth";

const scopes = ["openid", "profile", "email"];

const idTokenClaims = z.object({
  iss: z.literal(issuer),
  sub: z.string().refine(validSubject),
});

const userInfoClaims = z.object({
  sub: z.string(),
  email: z.email().nullish(),
  email_verified: z.boolean().optional(),
  name: z.string().nullish(),
  picture: z.string().nullish(),
});

export function configured(env: Env) {
  return Boolean(
    env.AUTH_CLIENT_ID && env.AUTH_CLIENT_SECRET && env.BETTER_AUTH_SECRET?.length >= 32,
  );
}

// Local session reads and logout should not require upstream discovery.
function auth(request: Request, env: Env, interactive = false) {
  if (!configured(env)) {
    throw new HTTPException(503, {
      message:
        "Configure AUTH_CLIENT_ID, AUTH_CLIENT_SECRET and BETTER_AUTH_SECRET (at least 32 characters).",
    });
  }

  return betterAuth({
    baseURL: new URL(request.url).origin,
    secret: env.BETTER_AUTH_SECRET,
    database: env.DB,
    account: { encryptOAuthTokens: true, accountLinking: { enabled: false } },
    session: { expiresIn: 7 * 24 * 60 * 60, disableSessionRefresh: true },
    plugins: interactive
      ? [
          genericOAuth({
            config: [
              {
                providerId,
                clientId: env.AUTH_CLIENT_ID,
                clientSecret: env.AUTH_CLIENT_SECRET,
                tokenEndpointAuth: { method: "client_secret_basic" },
                discoveryUrl: issuer + "/.well-known/openid-configuration",
                pkce: true,
                scopes,
                requireIdTokenVerification: true,
                disableProviderLogout: true,
                // genericOAuth verifies a present ID token and nonce before this
                // hook, but also invokes it when the token is missing.
                getUserInfo: async ({ idToken, accessToken, scopes: granted }) => {
                  if (
                    !idToken ||
                    !accessToken ||
                    !scopes.every((scope) => granted?.includes(scope)) ||
                    decodeProtectedHeader(idToken).alg !== "RS256"
                  ) {
                    return null;
                  }

                  const claims = idTokenClaims.safeParse(decodeJwt(idToken));

                  if (!claims.success) {
                    return null;
                  }

                  const response = await fetch(issuer + "/oauth2/userinfo", {
                    headers: { Authorization: "Bearer " + accessToken },
                    // Never send the access token on to a redirect. Workers rejects
                    // redirect: "error", so a 3xx comes back here and fails the ok check.
                    redirect: "manual",
                  });

                  if (!response.ok) {
                    return null;
                  }

                  const profile = userInfoClaims.safeParse(await response.json());
                  const { sub } = claims.data;

                  if (!profile.success || profile.data.sub !== sub) {
                    return null;
                  }

                  const { email, email_verified, name, picture } = profile.data;

                  return {
                    sub,
                    email: email ?? sub + "@users.sidequest.invalid",
                    emailVerified: Boolean(email) && email_verified === true,
                    name: name ?? "",
                    image: picture ?? undefined,
                  };
                },
                accountSubject: ({ profile }) => profile.sub ?? "",
              },
            ],
          }),
        ]
      : [],
  });
}

// The local grant store uses colon-delimited keys. Exclude the old encoded GitHub namespace.
export function validSubject(sub: string) {
  return /^[a-zA-Z0-9_-]+$/.test(sub);
}

export async function sessionSubject(request: Request, env: Env) {
  return (await browserIdentity(request, env))?.sub ?? null;
}

export async function browserIdentity(request: Request, env: Env) {
  if (!request.headers.get("cookie")?.includes("better-auth.session_token=")) {
    return null;
  }

  const session = await auth(request, env).api.getSession({ headers: request.headers });

  if (!session) {
    return null;
  }

  const sub = await env.DB.prepare(
    "SELECT accountId FROM account WHERE userId = ? AND providerId = ?",
  )
    .bind(session.user.id, providerId)
    .first<string>("accountId");

  return sub && validSubject(sub)
    ? { kind: "browser" as const, sub, id: session.session.id }
    : null;
}

export async function startLogin(request: Request, env: Env, callbackURL: string) {
  const { headers, response } = await auth(request, env, true).api.signInSocial({
    headers: request.headers,
    body: { provider: providerId, callbackURL, errorCallbackURL: "/?signin=cancelled" },
    returnHeaders: true,
  });

  if (!response.url) {
    throw new HTTPException(502, { message: "Shared sign-in failed." });
  }

  headers.set("Location", response.url);
  headers.set("Cache-Control", "no-store");

  return new Response(null, { status: 302, headers });
}

export function finishLogin(request: Request, env: Env) {
  return auth(request, env, true).handler(request);
}

export async function logout(request: Request, env: Env) {
  const { headers } = await auth(request, env).api.signOut({
    headers: request.headers,
    returnHeaders: true,
  });

  headers.set("Cache-Control", "no-store");

  return new Response(null, { status: 204, headers });
}
