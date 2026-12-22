/**
 * bun:sqlite-backed SessionStore — persistent, single-node production.
 * For multi-node, use `@hyper/session/redis`.
 */

import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import { dirname } from "node:path"
import type { SessionStore } from "./index.ts"

export interface SqliteSessionOptions {
  readonly path?: string
}

export function sqliteSessions(opts: SqliteSessionOptions = {}): SessionStore & {
  readonly sweep: () => void
  readonly close: () => void
} {
  const path = opts.path ?? "./.hyper/sessions.sqlite"
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const db = new Database(path, { create: true })
  // Wait for another process to finish its write instead of failing the request.
  db.run("PRAGMA busy_timeout = 5000;")
  db.run("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
  db.run(`
    CREATE TABLE IF NOT EXISTS hyper_sessions (
      id TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS hyper_sessions_expires ON hyper_sessions (expires);
  `)
  const stmtGet = db.prepare("SELECT data, expires FROM hyper_sessions WHERE id = ?")
  const stmtSet = db.prepare(
    "INSERT OR REPLACE INTO hyper_sessions (id, data, expires) VALUES (?, ?, ?)",
  )
  const stmtDel = db.prepare("DELETE FROM hyper_sessions WHERE id = ?")
  const stmtTouch = db.prepare(
    "UPDATE hyper_sessions SET expires = ? WHERE id = ? AND expires >= ?",
  )
  const stmtSweep = db.prepare("DELETE FROM hyper_sessions WHERE expires < ?")

  const sweep = (): void => {
    stmtSweep.run(Date.now())
  }
  // Abandoned sessions are never read again, so clear them now and then.
  sweep()
  let writes = 0

  return {
    get(id) {
      const row = stmtGet.get(id) as { data: string; expires: number } | undefined
      if (!row) return undefined
      if (row.expires < Date.now()) {
        stmtDel.run(id)
        return undefined
      }
      return JSON.parse(row.data) as Record<string, unknown>
    },
    set(id, data, ttlMs) {
      stmtSet.run(id, JSON.stringify(data), Date.now() + ttlMs)
      if (++writes % 1000 === 0) sweep()
    },
    destroy(id) {
      stmtDel.run(id)
    },
    touch(id, ttlMs) {
      const now = Date.now()
      return stmtTouch.run(now + ttlMs, id, now).changes > 0
    },
    sweep,
    close: () => db.close(),
  }
}
