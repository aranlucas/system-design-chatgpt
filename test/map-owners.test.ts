import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";

function run(input: string, ...args: string[]) {
  return spawnSync(process.execPath, ["scripts/map-owners.mjs", ...args], {
    input,
    encoding: "utf8",
  });
}

it("previews counts, then emits idempotent SQL for only the verified mappings", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE diagram_owners(user_id TEXT); INSERT INTO diagram_owners VALUES ('github%3A42'), ('github%3A43'), ('existing')",
  );
  const input = '[["github%3A42","subject42"]]';
  const preview = run(input);
  expect(preview.status).toBe(0);
  expect(db.prepare(preview.stdout).get()?.affected).toBe(1);
  const sql = run(input, "--sql").stdout;
  db.exec(sql);
  db.exec(sql);
  expect(db.prepare(preview.stdout).get()?.affected).toBe(0);
  expect(
    db
      .prepare("SELECT user_id FROM diagram_owners ORDER BY user_id")
      .all()
      .map((row) => row.user_id),
  ).toEqual(["existing", "github%3A43", "subject42"]);
});

it.each([
  '[["github%3A42","a"],["github%3A42","b"]]',
  '[["existing","target"]]',
  '[["github%3A42","bad%3A"]]',
])("rejects ambiguous or unsafe input %s", (input) => {
  const result = run(input, "--sql");
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
});

it("reports exactly which source is missing and flags an existing destination", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "CREATE TABLE diagram_owners(user_id TEXT); INSERT INTO diagram_owners VALUES ('github%3A1'),('taken')",
  );
  const preview = run('[["github%3A1","taken"],["github%3A2","unused"]]');
  expect(db.prepare(preview.stdout).all()).toEqual([
    { source: "github%3A1", destination: "taken", affected: 1, status: "destination occupied" },
    { source: "github%3A2", destination: "unused", affected: 0, status: "missing source" },
  ]);
});

it.each([[], ["--sql"]])("refuses two sources with the same destination", (...args) => {
  const result = run('[["github%3A1","a"],["github%3A2","a"]]', ...args);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
});
