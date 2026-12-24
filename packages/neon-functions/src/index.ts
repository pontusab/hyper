/**
 * @hyper/neon-functions — run a Hyper app on Neon Functions, which use Node 24 instead of Bun.
 *
 * Supplies the Bun globals Hyper needs, and stands in for the `Bun.Server` behind
 * `.ws()` routes and `clientIp()`.
 */

import type { AppLike } from "@hyper/core"
import { upgradeWebSocket } from "@neon/functions"
import { installBunGlobals, restoreNativeResponse } from "./runtime.ts"
import { type Topics, connectSocket } from "./websocket.ts"

export interface NeonOptions {
  /**
   * Reads the caller's address for `clientIp()`, rate limits, and idempotency. Default: the last
   * `X-Forwarded-For` entry, which Neon sets itself. Only read headers that callers can't set.
   */
  readonly clientIp?: (req: Request) => string | null
}

export interface NeonFunction {
  fetch(req: Request): Promise<Response>
}

interface UpgradeInit {
  readonly data?: unknown
  readonly headers?: Readonly<Record<string, string>>
}

/** Turn a Hyper app into a Neon Function: `export default toNeon(app)`. */
export function toNeon(target: AppLike, opts: NeonOptions = {}): NeonFunction {
  installBunGlobals()
  const app = "build" in target ? target.build() : target
  const readIp = opts.clientIp ?? forwardedFor
  const topics: Topics = new Map()
  const upgrades = new WeakMap<Request, Response>()

  const server = {
    requestIP(req: Request): { address: string } | null {
      const address = readIp(req)
      return address ? { address } : null
    },
    upgrade(req: Request, init: UpgradeInit = {}): boolean {
      if (!app.websocket || req.headers.get("upgrade")?.toLowerCase() !== "websocket") return false
      const protocol = init.headers?.["sec-websocket-protocol"]
      const { socket, response } = upgradeWebSocket(req, protocol ? { protocol } : {})
      connectSocket(socket, init.data, app.websocket, topics)
      upgrades.set(req, response)
      return true
    },
  }

  disposeOnEviction(app)

  return {
    async fetch(req) {
      restoreNativeResponse()
      const res = await app.fetch(req, server)
      // Hyper answers an upgrade with a placeholder. Neon needs its own response back, untouched.
      return upgrades.get(req) ?? res
    },
  }
}

function forwardedFor(req: Request): string | null {
  const ip = req.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim()
  if (ip) return ip
  // Neon always sets the header. `neon dev` has no proxy in front, so callers are local.
  const isNeonDev = process.env.NEON_DEV_PORT ?? process.env.NEON_DEV_PORT_BASE
  return isNeonDev ? "127.0.0.1" : null
}

/** Neon sends `SIGINT` before evicting an isolate and kills it 5 seconds later. */
function disposeOnEviction(app: { dispose(): Promise<void> }): void {
  if (process.versions.bun !== undefined) return
  process.once("SIGINT", () => {
    void app.dispose().finally(() => process.exit(0))
  })
}
