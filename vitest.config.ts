/// <reference types="vite/client" />
import { defineConfig } from "vitest/config";

export default defineConfig({
  define: { "import.meta.env.VITE_BUILD_SHA": JSON.stringify("test-revision") },
  resolve: {
    tsconfigPaths: true,
    alias: {
      // Lets tests instantiate DiagramRoom (room.ts) in node with a stub base class.
      "cloudflare:workers": new URL("./test/stubs/cloudflare-workers.ts", import.meta.url).pathname,
    },
  },
  test: {
    include: ["test/**/*.test.ts"],
    environment: "node",
    server: {
      deps: {
        // The OAuth provider imports "cloudflare:workers" at module scope, so it
        // has to go through vite's alias to the stub above rather than being
        // externalized to node's ESM loader.
        inline: ["@cloudflare/workers-oauth-provider"],
      },
    },
  },
});
