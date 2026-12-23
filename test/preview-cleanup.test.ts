import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";

// The cleanup workflow runs cf through npx without installing the project, so its
// pinned version drifts unless it is checked against the version the project tests.
it("pins the same cf version as the project", () => {
  const workflow = readFileSync(".github/workflows/preview-cleanup.yml", "utf8");
  const pinned = /^ {2}CF_VERSION: (\S+)$/m.exec(workflow)?.[1];

  const { devDependencies } = z
    .object({ devDependencies: z.object({ cf: z.string() }) })
    .parse(JSON.parse(readFileSync("package.json", "utf8")));

  expect(pinned).toBe(devDependencies.cf);
});
