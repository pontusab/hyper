/**
 * bun:sqlite-backed IdempotencyStore — persistent across process restarts
 * and suitable for single-node production. For multi-node, use `@hyper/idempotency/redis`.
 */

import type { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { CachedResponse, IdempotencyStore } from "./store.ts"

export interface SqliteIdempotencyOptions {
  readonly path?: string
  /** Use this open database instead of `path`, for example `durableObjectSqlite()` on Cloudflare. */
  readonly database?: Database
  /** Maximum cached responses before oldest entries are pruned. Default: 100_000. */
  readonly maxEntries?: number
}

export function sqliteIdempotency(opts: SqliteIdempotencyOptions = {}): IdempotencyStore & {
  readonly sweep: () => void
  readonly close: () => void
  readonly [Symbol.dispose]: () => void
  readonly [Symbol.asyncDispose]: () => Promise<void>
} {
  const db = opts.database ?? open(opts.path ?? "./.hyper/idempotency.sqlite")
  const maxEntries = opts.maxEntries ?? 100_000
  db.run(`
    CREATE TABLE IF NOT EXISTS hyper_idempotency (
      k TEXT PRIMARY KEY,
      status INTEGER NOT NULL,
      headers TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      fingerprint TEXT,
      encoding TEXT
    );
    CREATE INDEX IF NOT EXISTS hyper_idempotency_expires_at ON hyper_idempotency (expires_at);
    CREATE INDEX IF NOT EXISTS hyper_idempotency_created_at ON hyper_idempotency (created_at);
    CREATE TABLE IF NOT EXISTS hyper_idempotency_locks (
      k TEXT PRIMARY KEY,
      owner TEXT NOT NULL DEFAULT '',
      expires_at INTEGER NOT NULL
    );
  `)
  const columns = db.query("PRAGMA table_info(hyper_idempotency)").all() as { name: string }[]
  if (!columns.some((c) => c.name === "fingerprint")) {
    db.run("ALTER TABLE hyper_idempotency ADD COLUMN fingerprint TEXT")
  }
  if (!columns.some((c) => c.name === "encoding")) {
    db.run("ALTER TABLE hyper_idempotency ADD COLUMN encoding TEXT")
  }
  const lockColumns = db.query("PRAGMA table_info(hyper_idempotency_locks)").all() as {
    name: string
  }[]
  if (!lockColumns.some((c) => c.name === "owner")) {
    db.run("ALTER TABLE hyper_idempotency_locks ADD COLUMN owner TEXT NOT NULL DEFAULT ''")
  }
  const now = () => Date.now()
  const stmtGet = db.prepare(
    "SELECT status, headers, body, fingerprint, encoding, created_at AS createdAt, expires_at AS expiresAt FROM hyper_idempotency WHERE k = ?",
  )
  const stmtSet = db.prepare(
    "INSERT OR REPLACE INTO hyper_idempotency (k, status, headers, body, created_at, expires_at, fingerprint, encoding) VALUES (?,?,?,?,?,?,?,?)",
  )
  const stmtCount = db.prepare("SELECT COUNT(*) AS c FROM hyper_idempotency")
  const stmtPrune = db.prepare(
    "DELETE FROM hyper_idempotency WHERE rowid IN (SELECT rowid FROM hyper_idempotency ORDER BY created_at ASC, rowid ASC LIMIT ?)",
  )
  // One statement, so two processes sharing the file can't both take the lock.
  const stmtLock = db.prepare(
    `INSERT INTO hyper_idempotency_locks (k, owner, expires_at) VALUES (?, ?, ?)
     ON CONFLICT(k) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at WHERE expires_at < ?`,
  )
  const stmtRenew = db.prepare(
    "UPDATE hyper_idempotency_locks SET expires_at = ? WHERE k = ? AND owner = ?",
  )
  const stmtLockDel = db.prepare("DELETE FROM hyper_idempotency_locks WHERE k = ? AND owner = ?")
  const stmtSweep = db.prepare("DELETE FROM hyper_idempotency WHERE expires_at < ?")
  const stmtSweepLocks = db.prepare("DELETE FROM hyper_idempotency_locks WHERE expires_at < ?")

  const held = new Map<string, string[]>()
  let approxCount = (stmtCount.get() as { c: number } | undefined)?.c ?? 0

  const sweep = () => {
    const t = now()
    stmtSweep.run(t)
    stmtSweepLocks.run(t)
    const row = stmtCount.get() as { c: number } | undefined
    const count = row ? row.c : 0
    if (count > maxEntries) {
      stmtPrune.run(count - maxEntries)
      approxCount = maxEntries
    } else {
      approxCount = count
    }
  }
  // Most keys are never used again, so clear the expired ones now and then.
  sweep()
  let writes = 0
  const close = () => db.close()

  return {
    get(key) {
      const row = stmtGet.get(key) as
        | {
            status: number
            headers: string
            body: string
            fingerprint: string | null
            encoding: string | null
            createdAt: number
            expiresAt: number
          }
        | undefined
      if (!row) return undefined
      if (row.expiresAt < Date.now()) return undefined
      return {
        status: row.status,
        headers: JSON.parse(row.headers) as Record<string, string>,
        body: row.body,
        createdAt: row.createdAt,
        ...(row.fingerprint !== null && { fingerprint: row.fingerprint }),
        ...(row.encoding === "base64" && { encoding: "base64" as const }),
      } satisfies CachedResponse
    },
    set(key, value, ttlMs) {
      stmtSet.run(
        key,
        value.status,
        JSON.stringify(value.headers),
        value.body,
        value.createdAt,
        Date.now() + ttlMs,
        value.fingerprint ?? null,
        value.encoding ?? null,
      )
      approxCount++
      if (approxCount > maxEntries || ++writes % 1000 === 0) sweep()
    },
    lock(key, ttlMs, owner) {
      const t = Date.now()
      const token = owner ?? crypto.randomUUID()
      const acquired = stmtLock.run(key, token, t + ttlMs, t).changes > 0
      if (acquired && owner === undefined) {
        const list = held.get(key)
        if (list !== undefined) list.push(token)
        else held.set(key, [token])
      }
      return acquired
    },
    unlock(key, owner) {
      const token = owner ?? shiftToken(held, key)
      if (token === undefined) return
      stmtLockDel.run(key, token)
    },
    renew(key, ttlMs, owner) {
      const token = owner ?? peekToken(held, key)
      if (token === undefined) return
      stmtRenew.run(Date.now() + ttlMs, key, token)
    },
    sweep,
    close,
    [Symbol.dispose]: close,
    async [Symbol.asyncDispose]() {
      close()
    },
  }
}

function shiftToken(map: Map<string, string[]>, key: string): string | undefined {
  const list = map.get(key)
  if (list === undefined) return undefined
  const token = list.shift()
  if (list.length === 0) map.delete(key)
  return token
}

function peekToken(map: Map<string, string[]>, key: string): string | undefined {
  const list = map.get(key)
  if (list === undefined || list.length === 0) return undefined
  return list[list.length - 1]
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
