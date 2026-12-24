/**
 * Run a Hyper app on Cloudflare Workers, with the `nodejs_compat` flag.
 *
 *   import { workers } from "@hyper/core/workers"
 *   export default workers(app)
 *
 * Gives Hyper this host's functions in place of Bun's. Read bindings with
 * `import { env, waitUntil } from "cloudflare:workers"`.
 *
 * Not in `adapters/`: in an installed project `@hyper/core/workers` is a path to this file.
 */

import { createHash, timingSafeEqual } from "node:crypto"
export { type DurableObjectSql, durableObjectSqlite } from "./adapters/durable-object-sqlite.ts"
import { PortableCookieMap } from "./adapters/workers-cookies.ts"
import { type Topics, createUpgrade } from "./adapters/workers-ws.ts"
import { setHost } from "./runtime/host.ts"
import { type AppLike, resolveApp } from "./types.ts"

export interface WorkersHandler {
  fetch(req: Request): Response | Promise<Response>
}

/** The `fetch` handler for a Worker. Spread it to add others: `{ ...workers(app), scheduled }`. */
export function workers(app: AppLike): WorkersHandler {
  setHost({
    cookieMap: (header) => new PortableCookieMap(header),
    // Not xxHash3, but only ever compared with itself: ETags and cache keys.
    hash: (input) => {
      const data =
        typeof input === "string"
          ? input
          : ArrayBuffer.isView(input)
            ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
            : new Uint8Array(input)
      return createHash("sha256").update(data).digest("hex").slice(0, 32)
    },
    timingSafeEqual,
  })
  const { fetch, websocket } = resolveApp(app)
  // Workers also pass `env` and `ctx`. Hyper would take the second argument for a Bun server.
  if (websocket === undefined) return { fetch: (req) => fetch(req) }

  const topics: Topics = new Map()
  return {
    async fetch(req) {
      const upgrade = createUpgrade(websocket, topics)
      return upgrade.response(await fetch(req, upgrade.server))
    },
  }
}
