import { z } from "zod";
import { promiseResult } from "@/shared/promise-result.ts";
// Execute lifecycle SQL locally, including D1's transactional batch semantics.
import type { DatabaseSync, SQLInputValue, SQLOutputValue } from "node:sqlite";

interface SqlRows<T> {
  results: T[];
}

type Row = Record<string, SQLOutputValue>;

const paramsSchema = z.array(z.union([z.null(), z.string(), z.number()]));

export class SQLiteStatement {
  constructor(
    private db: DatabaseSync,
    private sql: string,
    private params: SQLInputValue[] = [],
  ) {}

  bind(...values: unknown[]) {
    return new SQLiteStatement(this.db, this.sql, paramsSchema.parse(values));
  }

  rows() {
    return this.db.prepare(this.sql).all(...this.params);
  }

  execute() {
    this.db.prepare(this.sql).run(...this.params);

    return {};
  }

  run() {
    return promiseResult(() => {
      return this.execute();
    });
  }

  first<T = Row>(): Promise<T | null> {
    return promiseResult(() => {
      // SAFETY: node:sqlite supplies the row for this SQL statement; T is the caller-selected D1 result contract, not a claim of runtime schema validation.
      return (this.db.prepare(this.sql).get(...this.params) as T | undefined) ?? null;
    });
  }

  all<T>(): Promise<SqlRows<T>> {
    return promiseResult(() => {
      // SAFETY: node:sqlite supplies rows for this SQL statement; T is the caller-selected D1 result contract.
      return { results: this.db.prepare(this.sql).all(...this.params) as T[] };
    });
  }
}
