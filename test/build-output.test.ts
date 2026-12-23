import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { z } from "zod";

// Runs the real package scripts in a copy of the project, so the Build Output the
// deploy commands upload is checked without racing the repository's own `build`.
const root = process.cwd();
let project: string;

const workerConfigSchema = z.object({
  env: z.record(
    z.string(),
    z.object({ type: z.string(), id: z.string().optional(), name: z.string().optional() }),
  ),
});

const rootConfigSchema = z.object({ buildContext: z.object({ isPreview: z.boolean() }) });

type StorageResources = Record<string, string | undefined>;

function build(script: "build" | "build:preview") {
  const result = spawnSync("pnpm", ["run", script], {
    cwd: project,
    encoding: "utf8",
    env: { ...process.env, GITHUB_SHA: "test-revision" },
  });

  expect(result.status, result.stderr || result.stdout).toBe(0);
  const output = join(project, ".cloudflare/output/v1");

  const { env } = workerConfigSchema.parse(
    JSON.parse(readFileSync(join(output, "workers/default/worker.config.json"), "utf8")),
  );

  const {
    buildContext: { isPreview },
  } = rootConfigSchema.parse(JSON.parse(readFileSync(join(output, "config.json"), "utf8")));

  const storage: StorageResources = {};

  for (const key of ["DB", "BUCKET", "OAUTH_KV"]) {
    storage[key] = env[key]?.id ?? env[key]?.name;
  }

  return { isPreview, storage };
}

beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), "sdc-build-"));

  const files = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  }).stdout.split("\0");

  // Skip deletions that are not committed yet.
  for (const file of files.filter((f) => f && existsSync(join(root, f)))) {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    cpSync(join(root, file), join(project, file), { recursive: true, verbatimSymlinks: true });
  }

  symlinkSync(join(root, "node_modules"), join(project, "node_modules"));
});

afterAll(() => {
  rmSync(project, { recursive: true, force: true });
});

it("builds previews against their own storage, never production's", () => {
  const production = build("build");
  const preview = build("build:preview");

  expect(production.isPreview).toBe(false);
  expect(preview.isPreview).toBe(true);

  for (const key of ["DB", "BUCKET", "OAUTH_KV"]) {
    expect(production.storage[key], key).toBeTruthy();
    expect(preview.storage[key], key).toBeTruthy();
    expect(preview.storage[key], key).not.toBe(production.storage[key]);
  }
}, 180_000);
