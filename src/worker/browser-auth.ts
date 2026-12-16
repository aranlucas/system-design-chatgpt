import { sessionSubject as browserUser, startLogin, logout } from "./shared-auth.ts";

import { HTTPException } from "hono/http-exception";
import { takeBudget } from "./request-limits.ts";

export { browserUser };

export async function requireBrowserUser(request: Request, env: Env) {
  const user = await browserUser(request, env);

  if (!user) {
    throw new HTTPException(401, { message: "Sign in with shared auth to manage your diagrams." });
  }

  return user;
}

/** Cookie-authenticated mutations must originate from our own page. */
export function requireSameOrigin(request: Request) {
  if (request.headers.get("Origin") !== new URL(request.url).origin) {
    throw new HTTPException(403, { message: "A same-origin request is required." });
  }
}

export async function browserLogin(
  request: Request,
  env: Env,
  callbackURL = "/",
): Promise<Response> {
  await takeBudget(
    env,
    `browser-login:${request.headers.get("CF-Connecting-IP") ?? "unknown"}`,
    20,
  );

  return startLogin(request, env, callbackURL);
}

export function browserLogout(request: Request, env: Env) {
  requireSameOrigin(request);

  return logout(request, env);
}
