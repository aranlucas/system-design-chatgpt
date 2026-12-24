// The real Worker with shared auth replaced, so sign-in works locally with made-up users.
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import worker from "../../src/worker/index.ts";

export { DiagramRoom } from "../../src/worker/index.ts";

const issuer = "https://auth.aranlucas.workers.dev/api/auth";

const realFetch = globalThis.fetch;

let keys: ReturnType<typeof generateKeyPair> | undefined;

function signingKeys() {
  keys ??= generateKeyPair("RS256");

  return keys;
}

async function token(request: Request) {
  // The code carries the chosen user and the login's nonce.
  const code = new URLSearchParams(await request.text()).get("code") ?? "";
  const [user = "", nonce = ""] = code.split(".");
  const { privateKey } = await signingKeys();

  const idToken = await new SignJWT({ nonce })
    .setProtectedHeader({ alg: "RS256", kid: "verify" })
    .setIssuer(issuer)
    .setAudience("verify")
    .setSubject(user)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);

  return Response.json({
    access_token: user,
    id_token: idToken,
    token_type: "Bearer",
    expires_in: 3600,
    scope: "openid profile email",
  });
}

async function jwks() {
  const jwk = await exportJWK((await signingKeys()).publicKey);

  return Response.json({ keys: [{ ...jwk, kid: "verify", alg: "RS256", use: "sig" }] });
}

function userInfo(request: Request) {
  const user = request.headers.get("Authorization")?.replace("Bearer ", "");

  return Response.json({ sub: user, name: user });
}

function sharedAuth(request: Request) {
  switch (request.url.slice(issuer.length)) {
    case "/.well-known/openid-configuration":
      return Response.json({
        issuer,
        authorization_endpoint: `${issuer}/oauth2/authorize`,
        token_endpoint: `${issuer}/oauth2/token`,
        userinfo_endpoint: `${issuer}/oauth2/userinfo`,
        jwks_uri: `${issuer}/jwks`,
      });
    case "/jwks":
      return jwks();
    case "/oauth2/token":
      return token(request);
    case "/oauth2/userinfo":
      return userInfo(request);
    default:
      return new Response(null, { status: 404 });
  }
}

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);

  const response = await (request.url.startsWith(issuer)
    ? sharedAuth(request)
    : realFetch(request));

  return response;
};

/** Shared auth's sign-in page: pick a user, or send X-Verify-User to skip the choice. */
function signInPage(request: Request, url: URL) {
  const user = url.searchParams.get("user") ?? request.headers.get("X-Verify-User");

  if (!user) {
    const links = ["alice", "bob"].map((name) => {
      url.searchParams.set("user", name);

      return `<p><a href="${url.href.replaceAll("&", "&amp;")}">Sign in as ${name}</a></p>`;
    });

    return new Response(links.join(""), { headers: { "Content-Type": "text/html" } });
  }

  const callback = new URL(url.searchParams.get("redirect_uri") ?? "/", url);
  callback.searchParams.set("code", `${user}.${url.searchParams.get("nonce") ?? ""}`);
  callback.searchParams.set("state", url.searchParams.get("state") ?? "");
  callback.searchParams.set("iss", issuer);

  return Response.redirect(callback.href, 302);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/verify/authorize") {
      return signInPage(request, url);
    }

    const response = await worker.fetch(request, env, ctx);
    const location = response.headers.get("Location");

    if (!location?.startsWith(`${issuer}/oauth2/authorize`)) {
      return response;
    }

    const local = new Response(response.body, response);
    local.headers.set("Location", `${url.origin}/verify/authorize${new URL(location).search}`);

    return local;
  },
} satisfies ExportedHandler<Env>;
