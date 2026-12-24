/**
 * bun:sqlite-backed RateLimitStore — survives process restart; well-
 * suited for single-node deployments. For multi-node, use `@hyper/rate-limit/redis`.
 */

import type { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { RateLimitResult, RateLimitStore } from "./index.ts"

export interface SqliteRateLimitOptions {
  readonly path?: string
  /** Use this open database instead of `path`, for example `durableObjectSqlite()` on Cloudflare. */
  readonly database?: Database
  /** Maximum tracked keys before oldest-expiring entries are pruned. Default: 100_000. */
  readonly maxEntries?: number
}

export function sqliteRateLimit(opts: SqliteRateLimitOptions = {}): RateLimitStore & {
  readonly sweep: () => void
  readonly close: () => void
  readonly [Symbol.dispose]: () => void
  readonly [Symbol.asyncDispose]: () => Promise<void>
} {
  const db = opts.database ?? open(opts.path ?? "./.hyper/rate-limit.sqlite")
  const maxEntries = opts.maxEntries ?? 100_000
  db.run(`
    CREATE TABLE IF NOT EXISTS hyper_rl (
      k TEXT PRIMARY KEY,
      count INTEGER NOT NULL,
      reset_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS hyper_rl_reset_at ON hyper_rl (reset_at);
  `)
  // Single atomic upsert so concurrent connections cannot double-count or miss window resets.
  const stmtTake = db.prepare(`
    INSERT INTO hyper_rl (k, count, reset_at) VALUES (?, 1, ?)
    ON CONFLICT(k) DO UPDATE SET
      count = CASE WHEN hyper_rl.reset_at <= ? THEN 1 ELSE hyper_rl.count + 1 END,
      reset_at = CASE WHEN hyper_rl.reset_at <= ? THEN excluded.reset_at ELSE hyper_rl.reset_at END
    RETURNING count, reset_at AS resetAt
  `)
  const stmtSweep = db.prepare("DELETE FROM hyper_rl WHERE reset_at <= ?")
  const stmtCount = db.prepare("SELECT COUNT(*) AS c FROM hyper_rl")
  const stmtPrune = db.prepare(
    "DELETE FROM hyper_rl WHERE rowid IN (SELECT rowid FROM hyper_rl ORDER BY reset_at ASC, rowid ASC LIMIT ?)",
  )

  let approxCount = (stmtCount.get() as { c: number } | undefined)?.c ?? 0
  let writes = 0

  const sweep = () => {
    stmtSweep.run(Date.now())
    const row = stmtCount.get() as { c: number } | undefined
    const count = row ? row.c : 0
    if (count > maxEntries) {
      stmtPrune.run(count - maxEntries)
      approxCount = maxEntries
    } else {
      approxCount = count
    }
  }
  const close = () => db.close()

  return {
    take(key, limit, windowMs): RateLimitResult {
      const now = Date.now()
      const row = stmtTake.get(key, now + windowMs, now, now) as {
        count: number
        resetAt: number
      }
      if (row.count === 1) approxCount++
      if (approxCount > maxEntries || ++writes % 1000 === 0) sweep()
      const allowed = row.count <= limit
      return {
        allowed,
        remaining: Math.max(0, limit - row.count),
        resetMs: Math.max(0, row.resetAt - now),
      }
    },
    sweep,
    close,
    [Symbol.dispose]: close,
    async [Symbol.asyncDispose]() {
      close()
    },
  }
}

function open(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  // Loaded here, so that the store can also run on hosts without `bun:sqlite`.
  const sqlite = process.getBuiltinModule("bun:sqlite") as typeof import("bun:sqlite")
  const db = new sqlite.Database(path, { create: true })
  // Wait for another process to finish its write instead of failing the request.
  db.run("PRAGMA busy_timeout = 5000;")
  db.run("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
  return db
}
