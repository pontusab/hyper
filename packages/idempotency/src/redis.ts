/**
 * Redis-backed IdempotencyStore, for more than one server. Uses Bun's built-in client.
 */

import { type RedisClient, redis } from "bun"
import type { CachedResponse, IdempotencyStore } from "./store.ts"

export interface RedisIdempotencyOptions {
  /** Default: `Bun.redis`, which reads `REDIS_URL`. */
  readonly client?: RedisClient
  /** Put in front of every key. Default: `"hyper:idempotency:"`. */
  readonly prefix?: string
}

const UNLOCK = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`

const RENEW = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return 0`

export function redisIdempotency(opts: RedisIdempotencyOptions = {}): IdempotencyStore {
  const client = opts.client ?? redis
  const prefix = opts.prefix ?? "hyper:idempotency:"
  // A request that outlived its lock mustn't release the one another server has taken since.
  const held = new Map<string, string>()
  return {
    async get(key) {
      const value = await client.get(`${prefix}response:${key}`)
      return value === null ? undefined : (JSON.parse(value) as CachedResponse)
    },
    async set(key, value, ttlMs) {
      const args = [`${prefix}response:${key}`, JSON.stringify(value), "PX", wholeMs(ttlMs)]
      await client.send("SET", args)
    },
    async lock(key, ttlMs) {
      const token = crypto.randomUUID()
      const args = [`${prefix}lock:${key}`, token, "NX", "PX", wholeMs(ttlMs)]
      if ((await client.send("SET", args)) === null) return false
      held.set(key, token)
      return true
    },
    async unlock(key) {
      const token = held.get(key)
      if (token === undefined) return
      held.delete(key)
      await client.send("EVAL", [UNLOCK, "1", `${prefix}lock:${key}`, token])
    },
    async renew(key, ttlMs) {
      const token = held.get(key)
      if (token === undefined) return
      await client.send("EVAL", [RENEW, "1", `${prefix}lock:${key}`, token, wholeMs(ttlMs)])
    },
  }
}

/** Redis refuses fractions and anything below 1. */
function wholeMs(ms: number): string {
  return Math.max(1, Math.ceil(ms)).toString()
}
