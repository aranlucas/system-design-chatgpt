import { execFileSync } from "node:child_process";
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  define: {
    "import.meta.env.VITE_BUILD_SHA": JSON.stringify(
      process.env.WORKERS_CI_COMMIT_SHA ??
        process.env.GITHUB_SHA ??
        execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
    ),
  },
  plugins: [react(), cloudflare()],
  // Vite leaves server builds unminified by default; the Worker is deployed code too.
  build: { manifest: true, minify: true },
});
