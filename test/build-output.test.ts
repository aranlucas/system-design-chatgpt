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
import {
  cookies,
  redirectTarget,
  startBuiltWorker,
  userInfoUrl,
} from "@test/helpers/built-worker.ts";
import { requiredTestValue } from "@test/helpers/required-test-value.ts";

// Runs the real package scripts in a copy of the project, so the Build Output the
// deploy commands upload is checked without racing the repository's own `build`.
const root = process.cwd();
let project: string;
let production: ReturnType<typeof build>;
let worker: Awaited<ReturnType<typeof startBuiltWorker>> | undefined;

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
    env: {
      ...process.env,
      GITHUB_SHA: "test-revision",
      // A fixture install can relink the checkout's dependencies into this temporary copy.
      PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
    },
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

beforeAll(async () => {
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

  production = build("build");
  worker = await startBuiltWorker(join(project, ".cloudflare/output/v1/workers/default"));
}, 180_000);

afterAll(async () => {
  await worker?.dispose();
  rmSync(project, { recursive: true, force: true });
});

it("builds previews against their own storage, never production's", () => {
  const preview = build("build:preview");

  expect(production.isPreview).toBe(false);
  expect(preview.isPreview).toBe(true);

  for (const key of ["DB", "BUCKET", "OAUTH_KV"]) {
    expect(production.storage[key], key).toBeTruthy();
    expect(preview.storage[key], key).toBeTruthy();
    expect(preview.storage[key], key).not.toBe(production.storage[key]);
  }
}, 180_000);

// Node's fetch accepts redirect: "error" and the Workers runtime does not, so
// shared-auth.test.ts cannot catch it.
it("signs in through shared auth in the Workers runtime", async () => {
  const { call, signIn } = requiredTestValue(worker);
  const callback = await signIn();
  expect(callback.status).toBe(302);
  const session = await call("/api/auth/session", cookies(callback));
  expect(await session.json()).toEqual({ signedIn: true });
});

it("refuses a redirecting UserInfo response without following it", async () => {
  const { redirectUserInfo, requests, signIn } = requiredTestValue(worker);
  redirectUserInfo();
  const callback = await signIn();
  expect(requests).toContain(userInfoUrl);
  expect(requests).not.toContain(redirectTarget);
  expect(callback.status).toBe(302);
  expect(cookies(callback)).not.toContain("session_token=");
});
