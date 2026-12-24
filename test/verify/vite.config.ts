// Runs the app and Worker locally with throwaway storage. worker.ts stands in for shared auth.
import { readFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { RUN_WORKER_FIRST } from "../../src/worker/oauth-paths.ts";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  define: { "import.meta.env.VITE_BUILD_SHA": JSON.stringify("verify") },
  server: { host: "127.0.0.1", port: 5330, strictPort: true },
  plugins: [
    react(),
    {
      // @cloudflare/vite-plugin 2.2.3 denies dev access to every import of cloudflare.config.ts,
      // including this file the Worker needs.
      name: "load-config-import",
      load: (id: string) =>
        id.endsWith("/src/worker/oauth-paths.ts") ? readFile(id, "utf8") : null,
    },
    cloudflare({
      persistState: { path: path("../../.cloudflare/verify") },
      types: { generate: false },
      config: (loaded) => ({
        ...loaded,
        worker: {
          ...loaded.worker,
          entrypoint: path("worker.ts"),
          // shared-auth.ts fetches UserInfo with redirect: "error", which the runtime rejects
          // without this flag. The deployed config does not set it: remove it here once sign-in
          // works without it.
          compatibilityFlags: [...(loaded.worker.compatibilityFlags ?? []), "fetch_redirect_error"],
          assets: {
            ...loaded.worker.assets,
            runWorkerFirst: [...RUN_WORKER_FIRST, "/verify/*"],
          },
          env: {
            ...loaded.worker.env,
            AUTH_CLIENT_ID: { type: "text", value: "verify" },
            AUTH_CLIENT_SECRET: { type: "text", value: "verify-only-client-secret" },
            BETTER_AUTH_SECRET: { type: "text", value: "verify-only-session-secret-32-characters" },
          },
        },
      }),
    }),
  ],
});
