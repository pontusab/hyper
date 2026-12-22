/**
 * Bun.sql wrapper that emits query events.
 *
 * Usage:
 *   import { sql as raw } from "bun"
 *   import { wrapBunSql } from "@hyper/log/bun-sql"
 *   const sql = wrapBunSql(raw, () => ctx.log)
 */

import type { LogBuilder } from "./types.ts"

type GetLog = () => LogBuilder | undefined
type BunSql = (...args: any[]) => any

/** Methods that hand a new `sql` to their callback. */
const SCOPED = new Set<PropertyKey>(["begin", "transaction", "savepoint", "beginDistributed"])

export function wrapBunSql<S extends BunSql>(sql: S, getLog: GetLog): S {
  return new Proxy(sql, {
    apply(target, self, args) {
      const out = Reflect.apply(target, self, args)
      // `sql({ ... })` and `sql("name")` build a fragment. Only a template is a query.
      return Array.isArray(args[0]) && "raw" in args[0] ? timed(out, getLog) : out
    },
    get(target, prop) {
      const v = Reflect.get(target, prop, target)
      if (typeof v !== "function") return v
      if (prop === "unsafe" || prop === "file") {
        return (...args: unknown[]) => timed(v.apply(target, args), getLog)
      }
      if (prop === "reserve") {
        return async (...args: unknown[]) => wrapBunSql(await v.apply(target, args), getLog)
      }
      if (SCOPED.has(prop)) {
        return (...args: unknown[]) =>
          v.apply(
            target,
            args.map((a) =>
              typeof a === "function" ? (tx: BunSql) => a(wrapBunSql(tx, getLog)) : a,
            ),
          )
      }
      return v
    },
  })
}

/**
 * Bun runs a query when it's awaited, and one used inside another never runs by itself.
 * So the query object stays as it is, and the clock starts at the first `then()`.
 */
function timed<Q>(query: Q, getLog: GetLog): Q {
  const q = query as Q & Promise<unknown>
  const then = q.then
  Object.defineProperty(q, "then", {
    configurable: true,
    value: (onOk?: (v: unknown) => unknown, onErr?: (e: unknown) => unknown) => {
      Object.defineProperty(q, "then", { configurable: true, value: then })
      const start = performance.now()
      const log = getLog()
      const record = (fields?: Record<string, unknown>): void => {
        const event = log?.child("db.query").set({ took_ms: performance.now() - start, ...fields })
        if (fields) event?.level("error")
        event?.finish()
      }
      return then
        .call(
          q,
          (out) => {
            record()
            return out
          },
          (err) => {
            record({ err: String(err) })
            throw err
          },
        )
        .then(onOk, onErr)
    },
  })
  return query
}
