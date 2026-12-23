import { strictFake } from "@test/helpers/strict-fake.ts";

interface SqlRows<T> {
  results: T[];
}

interface StatementCore {
  run(): Promise<Record<string, never>>;
  first<T>(): Promise<T | null>;
  all<T>(): Promise<SqlRows<T>>;
}

interface StatementSource<S extends StatementCore> extends StatementCore {
  bind(...values: unknown[]): S;
}

interface DatabaseSource<S extends StatementCore> {
  prepare(query: string): StatementSource<S>;
  batch(statements: S[]): Promise<(Record<string, never> | unknown[])[]>;
}

function result<T>(results: T[]): D1Result<T> {
  return {
    success: true,
    results,
    meta: strictFake<D1Response["meta"]>({ changes: results.length, last_row_id: 0 }),
  };
}

/** Exposes only the D1 capabilities our SQL backends implement; unsupported metadata throws. */
export function d1Adapter<S extends StatementCore>(source: DatabaseSource<S>): D1Database {
  const statements = new WeakMap<D1PreparedStatement, S>();

  function prepare(query: string, values: unknown[] = []): D1PreparedStatement {
    const underlying = source.prepare(query).bind(...values);

    const statement = strictFake<D1PreparedStatement>({
      bind: (...next) => prepare(query, next),
      async first<T>(column?: string): Promise<T | null> {
        if (column === undefined) {
          return underlying.first<T>();
        }

        const row = await underlying.first<Record<string, T>>();

        if (row && !(column in row)) {
          throw new Error(`D1_COLUMN_NOTFOUND: ${column}`);
        }

        return row?.[column] ?? null;
      },
      async run<T>(): Promise<D1Result<T>> {
        await underlying.run();

        return result<T>([]);
      },
      async all<T>(): Promise<D1Result<T>> {
        return result((await underlying.all<T>()).results);
      },
    });

    statements.set(statement, underlying);

    return statement;
  }

  return strictFake<D1Database>({
    prepare,
    exec() {
      throw new Error("Unsupported D1 exec");
    },
    async batch<T>(batch: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const originals = batch.map((statement) => {
        const original = statements.get(statement);

        if (!original) {
          throw new Error("Statement belongs to another fake database");
        }

        return original;
      });

      const completed = await source.batch(originals);

      // SAFETY: D1 lets the caller choose the row shape for all statements.
      return completed.map((rows) => result<T>(Array.isArray(rows) ? (rows as T[]) : []));
    },
  });
}
