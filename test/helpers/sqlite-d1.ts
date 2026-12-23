import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { SQLiteStatement } from "@test/helpers/sqlite-statement.ts";
import { promiseResult } from "@/shared/promise-result.ts";

export class SQLiteD1 {
  readonly sql = new DatabaseSync(":memory:");

  prepare(sql: string) {
    return new SQLiteStatement(this.sql, sql);
  }

  batch(statements: SQLiteStatement[]) {
    return promiseResult(() => {
      this.sql.exec("BEGIN");

      try {
        const results = statements.map((statement) => statement.rows());
        this.sql.exec("COMMIT");

        return results;
      } catch (error) {
        this.sql.exec("ROLLBACK");
        throw error;
      }
    });
  }

  /** Rows matching a condition, for asserting what the Worker stored. */
  count(table: string, where = "1", ...params: SQLInputValue[]) {
    const row = this.sql
      .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`)
      .get(...params);

    return Number(row?.n);
  }

  /** Change stored rows behind the Worker's back; a setup that matches nothing is an error. */
  write(sql: string, ...params: SQLInputValue[]) {
    if (!this.sql.prepare(sql).run(...params).changes) {
      throw new Error(`Test write changed no rows: ${sql}`);
    }
  }
}
