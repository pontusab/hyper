/**
 * Query-event helper for Drizzle. Not a hard dependency — users wire it
 * themselves with their own drizzle instance.
 *
 * Usage:
 *   import { drizzle } from "drizzle-orm/bun-sqlite"
 *   import { wrapDrizzle } from "@hyper/log/drizzle"
 *   const db = wrapDrizzle(drizzle(...), () => ctx.log)
 */

import type { LogBuilder } from "./types.ts"

type GetLog = () => LogBuilder | undefined
type QueryMethod = (q: unknown, ...rest: readonly unknown[]) => Promise<unknown>

/**
 * Minimal interface so we don't depend on drizzle-orm types.
 * Works against any object exposing an `execute(query)` or `run(query)` method.
 */
interface ExecutableDb {
  execute?: QueryMethod
  run?: QueryMethod
}

export function wrapDrizzle<Db extends ExecutableDb>(db: Db, getLog: GetLog): Db {
  const hook = async (method: "execute" | "run", q: unknown, rest: readonly unknown[]) => {
    const fn = db[method]
    if (typeof fn !== "function") {
      throw new TypeError(`wrapDrizzle: db.${method} is not a function`)
    }
    const start = performance.now()
    const log = getLog()
    try {
      const out = await fn.call(db, q, ...rest)
      log
        ?.child("db.query")
        .set({ method, took_ms: performance.now() - start })
        .finish()
      return out
    } catch (e) {
      log
        ?.child("db.query")
        .set({ method, took_ms: performance.now() - start, err: String(e) })
        .level("error")
        .finish()
      throw e
    }
  }
  // Inherit from the client. Spreading it would drop class methods such as `select()`.
  const patched = Object.create(db) as Db & ExecutableDb
  if (typeof db.execute === "function") {
    patched.execute = (q: unknown, ...rest: readonly unknown[]) => hook("execute", q, rest)
  }
  if (typeof db.run === "function") {
    patched.run = (q: unknown, ...rest: readonly unknown[]) => hook("run", q, rest)
  }
  return patched
}
