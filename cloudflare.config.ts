import { bindings, defineConfig, exports } from "cf/config";

import * as entrypoint from "./src/worker/index.ts" with { type: "cf-worker" };

// The paths the assets router must send to the Worker, not to index.html. Vite's dev server refuses
// to load any file this config imports, so never import a module the Worker also uses.
const RUN_WORKER_FIRST = [
  "/api/*",
  "/ws/*",
  "/d/*",
  "/mcp",
  "/authorize",
  "/oauth/*",
  "/.well-known/oauth-*",
  "/.well-known/openai-apps-challenge",
];

const COMPATIBILITY_FLAGS = ["nodejs_compat", "global_fetch_strictly_public"];

// The Vite plugin passes only declared secrets to the local Worker. They are declared for the dev
// server alone, so builds and deploys are unchanged. The values come from .env.schema.
function devSecrets(mode: string | undefined) {
  if (mode !== "development") {
    return {};
  }

  return {
    BETTER_AUTH_SECRET: bindings.secret(),
    AUTH_CLIENT_ID: bindings.secret(),
    AUTH_CLIENT_SECRET: bindings.secret(),
    MCP_EVENT_CALLBACK_HOSTS: bindings.secret(),
    OPENAI_APPS_CHALLENGE: bindings.secret(),
  };
}

export default defineConfig((ctx) => {
  if (ctx.isPreview) {
    return {
      worker: {
        exports: {
          DiagramRoom: exports.durableObject({ storage: "sqlite" }),
        },
        name: "system-design-chatgpt",
        compatibilityDate: "2026-09-01",
        compatibilityFlags: COMPATIBILITY_FLAGS,
        entrypoint,
        observability: {
          enabled: true,
        },
        assets: {
          notFoundHandling: "single-page-application",
          runWorkerFirst: RUN_WORKER_FIRST,
        },
        env: {
          DB: bindings.d1({
            name: "system-design-chatgpt-preview",
            id: "c30f0c8e-3349-42c4-a976-e3e5601cd295",
          }),
          BUCKET: bindings.r2({
            name: "system-design-chatgpt-preview",
          }),
          // bindings.kv takes only the id.
          OAUTH_KV: bindings.kv({ id: "0826131f4f664cc4a793411a263ef106" }),
          ROOM: bindings.durableObject({
            worker: "system-design-chatgpt",
            exportName: "DiagramRoom",
          }),
          ASSETS: bindings.assets(),
        },
      },
    };
  }

  return {
    worker: {
      exports: {
        DiagramRoom: exports.durableObject({ storage: "sqlite" }),
      },
      name: "system-design-chatgpt",
      compatibilityDate: "2026-09-01",
      compatibilityFlags: COMPATIBILITY_FLAGS,
      entrypoint,
      observability: {
        enabled: true,
      },
      assets: {
        notFoundHandling: "single-page-application",
        runWorkerFirst: RUN_WORKER_FIRST,
      },
      env: {
        DB: bindings.d1({
          name: "system-design-chatgpt",
          id: "44457e48-2445-4405-abc3-f5b514c6bee5",
        }),
        BUCKET: bindings.r2({
          name: "system-design-chatgpt",
        }),
        // bindings.kv takes only the id.
        OAUTH_KV: bindings.kv({ id: "ef2283e33e7d45398b5dc7db2a212e6e" }),
        ROOM: bindings.durableObject({
          worker: "system-design-chatgpt",
          exportName: "DiagramRoom",
        }),
        ASSETS: bindings.assets(),
        ...devSecrets(ctx.mode),
      },
    },
  };
});
