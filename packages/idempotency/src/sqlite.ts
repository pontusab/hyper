/**
 * bun:sqlite-backed IdempotencyStore — persistent across process restarts
 * and suitable for single-node production. For multi-node, use `@hyper/idempotency/redis`.
 */

import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { CachedResponse, IdempotencyStore } from "./store.ts"

export interface SqliteIdempotencyOptions {
  readonly path?: string
}

export function sqliteIdempotency(opts: SqliteIdempotencyOptions = {}): IdempotencyStore & {
  readonly sweep: () => void
  readonly close: () => void
} {
  const path = opts.path ?? "./.hyper/idempotency.sqlite"
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { create: true })
  // Wait for another process to finish its write instead of failing the request.
  db.run("PRAGMA busy_timeout = 5000;")
  db.run("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
  db.run(`
    CREATE TABLE IF NOT EXISTS hyper_idempotency (
      k TEXT PRIMARY KEY,
      status INTEGER NOT NULL,
      headers TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS hyper_idempotency_locks (
      k TEXT PRIMARY KEY,
      expires_at INTEGER NOT NULL
    );
  `)
  const columns = db.query("PRAGMA table_info(hyper_idempotency)").all() as { name: string }[]
  if (!columns.some((c) => c.name === "fingerprint")) {
    db.run("ALTER TABLE hyper_idempotency ADD COLUMN fingerprint TEXT")
  }
  const now = () => Date.now()
  const stmtGet = db.prepare(
    "SELECT status, headers, body, fingerprint, created_at AS createdAt, expires_at AS expiresAt FROM hyper_idempotency WHERE k = ?",
  )
  const stmtSet = db.prepare(
    "INSERT OR REPLACE INTO hyper_idempotency (k, status, headers, body, created_at, expires_at, fingerprint) VALUES (?,?,?,?,?,?,?)",
  )
  // One statement, so two processes sharing the file can't both take the lock.
  const stmtLock = db.prepare(
    `INSERT INTO hyper_idempotency_locks (k, expires_at) VALUES (?, ?)
     ON CONFLICT(k) DO UPDATE SET expires_at = excluded.expires_at WHERE expires_at < ?`,
  )
  const stmtRenew = db.prepare("UPDATE hyper_idempotency_locks SET expires_at = ? WHERE k = ?")
  const stmtLockDel = db.prepare("DELETE FROM hyper_idempotency_locks WHERE k = ?")
  const stmtSweep = db.prepare("DELETE FROM hyper_idempotency WHERE expires_at < ?")
  const stmtSweepLocks = db.prepare("DELETE FROM hyper_idempotency_locks WHERE expires_at < ?")

  const sweep = () => {
    const t = now()
    stmtSweep.run(t)
    stmtSweepLocks.run(t)
  }
  // Most keys are never used again, so clear the expired ones now and then.
  sweep()
  let writes = 0

  return {
    get(key) {
      const row = stmtGet.get(key) as
        | {
            status: number
            headers: string
            body: string
            fingerprint: string | null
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
      )
      if (++writes % 1000 === 0) sweep()
    },
    lock(key, ttlMs) {
      const t = Date.now()
      return stmtLock.run(key, t + ttlMs, t).changes > 0
    },
    unlock(key) {
      stmtLockDel.run(key)
    },
    renew(key, ttlMs) {
      stmtRenew.run(Date.now() + ttlMs, key)
    },
    sweep,
    close: () => db.close(),
  }
}
