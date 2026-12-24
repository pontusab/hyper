/** The SQLite database of a Cloudflare Durable Object, behind the parts of `bun:sqlite` that Hyper's stores use. */

import type { Database } from "bun:sqlite"

type Row = Record<string, unknown>

/** `ctx.storage.sql` in a Durable Object. */
export interface DurableObjectSql {
  exec(query: string, ...bindings: unknown[]): { toArray(): unknown[] }
}

/**
 * Lets the `/sqlite` stores keep their data in a Durable Object:
 *
 *   sqliteSessions({ database: durableObjectSqlite(ctx.storage.sql) })
 */
export function durableObjectSqlite(sql: DurableObjectSql): Database {
  const prepare = (query: string) => ({
    get: (...values: unknown[]) => (sql.exec(query, ...values).toArray()[0] as Row) ?? null,
    all: (...values: unknown[]) => sql.exec(query, ...values).toArray() as Row[],
    run(...values: unknown[]) {
      sql.exec(query, ...values).toArray()
      const [row] = sql.exec("SELECT changes() AS changes").toArray() as { changes: number }[]
      return { changes: row!.changes }
    },
  })
  return {
    prepare,
    query: prepare,
    run: (query: string) => prepare(query).run(),
    // The Durable Object owns the database.
    close() {},
  } as unknown as Database
}
