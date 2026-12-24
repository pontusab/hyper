/**
 * Redis-backed SessionStore, for more than one server. Uses Bun's built-in client.
 */

import type { RedisClient } from "bun"
import type { SessionStore } from "./index.ts"

export interface RedisSessionOptions {
  /**
   * Default: `Bun.redis`, which reads `REDIS_URL`. Without Bun, pass an object that sends commands
   * to your Redis, for example over HTTP.
   */
  readonly client?: Pick<RedisClient, "get" | "send">
  /** Put in front of every key. Default: `"hyper:session:"`. */
  readonly prefix?: string
}

export function redisSessions(opts: RedisSessionOptions = {}): SessionStore & {
  touch(id: string, ttlMs: number): Promise<boolean>
} {
  const client = opts.client ?? Bun.redis
  const prefix = opts.prefix ?? "hyper:session:"
  return {
    async get(id) {
      const value = await client.get(prefix + id)
      return value === null ? undefined : (JSON.parse(value) as Record<string, unknown>)
    },
    async set(id, data, ttlMs) {
      await client.send("SET", [prefix + id, JSON.stringify(data), "PX", wholeMs(ttlMs)])
    },
    async destroy(id) {
      await client.send("DEL", [prefix + id])
    },
    async touch(id, ttlMs) {
      return Number(await client.send("PEXPIRE", [prefix + id, wholeMs(ttlMs)])) === 1
    },
  }
}

/** Redis refuses fractions and anything below 1. */
function wholeMs(ms: number): string {
  return Math.max(1, Math.ceil(ms)).toString()
}
