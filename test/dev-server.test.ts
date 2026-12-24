import { cloudflare } from "@cloudflare/vite-plugin";
import { createServer } from "vite";
import { expect, it } from "vitest";

// @cloudflare/vite-plugin denies dev access to every file cloudflare.config.ts imports, so
// importing a Worker module there breaks `pnpm dev` while builds and the other tests still pass.
it("serves the Worker from the Vite dev server", async () => {
  const server = await createServer({
    configFile: false,
    logLevel: "silent",
    server: { host: "127.0.0.1", port: 0 },
    plugins: [
      cloudflare({ persistState: false, inspectorPort: false, types: { generate: false } }),
    ],
  });

  try {
    await server.listen();
    const origin = server.resolvedUrls?.local[0];
    const metadata = await fetch(new URL("/.well-known/oauth-protected-resource/mcp", origin));

    expect(metadata.status).toBe(200);
    await expect(metadata.json()).resolves.toMatchObject({
      resource: new URL("/mcp", origin).href,
    });

    // The config repeats this path, so check that it reaches the Worker and not index.html.
    const mcp = await fetch(new URL("/mcp", origin), { headers: { Accept: "text/html" } });
    expect(mcp.status).toBe(401);
  } finally {
    await server.close();
  }
}, 60_000);
