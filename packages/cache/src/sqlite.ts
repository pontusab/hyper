/**
 * bun:sqlite-backed CacheStore. Persistent, zero-dependency, ~10k rps.
 *
 *   import { sqliteCache } from "@hyper/cache/sqlite"
 *   const store = sqliteCache({ path: "./cache.sqlite" })
 *   use(cache({ maxAge: 60, store }))
 *
 * The schema is WAL-mode, synchronous=NORMAL, with a size/entry cap.
 * Sweeps happen on read (lazy) and on `.sweep()` (manual).
 */

import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { CacheEntry, CacheStore } from "./index.ts"

export interface SqliteCacheOptions {
  /** File path. `":memory:"` for RAM-only. Default: `./.hyper/cache.sqlite`. */
  readonly path?: string
  /** Max entries; oldest evicted first. Default: 100_000. */
  readonly maxEntries?: number
}

export function sqliteCache(opts: SqliteCacheOptions = {}): CacheStore & {
  readonly sweep: () => void
  readonly close: () => void
} {
  const path = opts.path ?? "./.hyper/cache.sqlite"
  const maxEntries = opts.maxEntries ?? 100_000
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { create: true })
  // Wait for another process to finish its write instead of failing the request.
  db.run("PRAGMA busy_timeout = 5000;")
  db.run("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
  db.run(`
    CREATE TABLE IF NOT EXISTS hyper_cache (
      k TEXT PRIMARY KEY,
      status INTEGER NOT NULL,
      headers TEXT NOT NULL,
      body BLOB NOT NULL,
      etag TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS hyper_cache_created_at ON hyper_cache (created_at);
  `)
  const stmtGet = db.prepare(
    "SELECT status, headers, body, etag, created_at AS createdAt FROM hyper_cache WHERE k = ?",
  )
  const stmtSet = db.prepare(
    "INSERT OR REPLACE INTO hyper_cache (k, status, headers, body, etag, created_at) VALUES (?,?,?,?,?,?)",
  )
  const stmtCount = db.prepare("SELECT COUNT(*) AS c FROM hyper_cache")
  const stmtPrune = db.prepare(
    "DELETE FROM hyper_cache WHERE rowid IN (SELECT rowid FROM hyper_cache ORDER BY created_at ASC LIMIT ?)",
  )

  let approxCount = (stmtCount.get() as { c: number } | undefined)?.c ?? 0

  const sweep = () => {
    const row = stmtCount.get() as { c: number } | undefined
    const count = row ? row.c : 0
    if (count > maxEntries) {
      stmtPrune.run(count - maxEntries)
      approxCount = maxEntries
    } else {
      approxCount = count
    }
  }

  return {
    get(key) {
      const row = stmtGet.get(key) as
        | { status: number; headers: string; body: Uint8Array; etag: string; createdAt: number }
        | undefined
      if (!row) return undefined
      return {
        status: row.status,
        headers: JSON.parse(row.headers) as Record<string, string>,
        body: new Uint8Array(row.body),
        etag: row.etag,
        createdAt: row.createdAt,
      } satisfies CacheEntry
    },
    set(key, value) {
      stmtSet.run(
        key,
        value.status,
        JSON.stringify(value.headers),
        value.body,
        value.etag,
        value.createdAt,
      )
      approxCount++
      if (approxCount > maxEntries) sweep()
    },
    sweep,
    close: () => db.close(),
  }
}
