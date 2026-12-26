// Runs the app and Worker locally with throwaway storage. worker.ts stands in for shared auth.
import { fileURLToPath, URL } from "node:url";
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  define: { "import.meta.env.VITE_BUILD_SHA": JSON.stringify("verify") },
  // Never read a developer's real .env or .dev.vars.
  envDir: false,
  server: { host: "127.0.0.1", strictPort: true },
  plugins: [
    react(),
    cloudflare({
      persistState: { path: path("../../.cloudflare/local-state") },
      types: { generate: false },
      // Servers that start together can pick the same inspector port.
      inspectorPort: false,
      config: (loaded) => {
        const workerFirst = loaded.worker.assets?.runWorkerFirst;

        return {
          ...loaded,
          worker: {
            ...loaded.worker,
            entrypoint: path("worker.ts"),
            assets: {
              ...loaded.worker.assets,
              runWorkerFirst: Array.isArray(workerFirst) ? [...workerFirst, "/verify/*"] : true,
            },
            env: {
              ...loaded.worker.env,
              AUTH_CLIENT_ID: { type: "text", value: "verify" },
              AUTH_CLIENT_SECRET: { type: "text", value: "verify-only-client-secret" },
              BETTER_AUTH_SECRET: {
                type: "text",
                value: "verify-only-session-secret-32-characters",
              },
            },
          },
        };
      },
    }),
  ],
});
