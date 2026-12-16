/// <reference types="node" />
// D1 migrations cannot supply deployment-specific, operator-verified identity pairs.
import { readFileSync } from "node:fs";
import { z } from "zod";

const mappings = z
  .array(z.tuple([z.string().regex(/^github%3A[1-9]\d*$/), z.string().regex(/^[A-Za-z0-9_-]+$/)]))
  .min(1);

function readPairs() {
  try {
    return mappings.parse(JSON.parse(readFileSync(0, "utf8")));
  } catch {
    throw new Error("Expected a JSON array of [encoded GitHub identity, shared-auth sub] pairs.");
  }
}

const pairs = readPairs();

if (new Set(pairs.map(([old]) => old)).size !== pairs.length) {
  throw new Error("Duplicate source identity.");
}

if (new Set(pairs.map(([, sub]) => sub)).size !== pairs.length) {
  throw new Error("Duplicate destination subject.");
}

// Both columns are restricted to literal-safe characters above. Never connect to D1.
const queries = pairs.map(([old, sub]) =>
  process.argv[2] === "--sql"
    ? `UPDATE diagram_owners SET user_id = '${sub}' WHERE user_id = '${old}';`
    : `SELECT '${old}' AS source, '${sub}' AS destination, count(*) AS affected,
       CASE WHEN count(*) = 0 THEN 'missing source'
            WHEN EXISTS (SELECT 1 FROM diagram_owners WHERE user_id = '${sub}') THEN 'destination occupied'
            ELSE 'ready' END AS status
       FROM diagram_owners WHERE user_id = '${old}'`,
);

process.stdout.write(
  process.argv[2] === "--sql" ? queries.join("\n") + "\n" : queries.join("\nUNION ALL\n") + ";\n",
);
