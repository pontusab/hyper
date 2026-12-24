/**
 * Redis-backed IdempotencyStore, for more than one server. Uses Bun's built-in client.
 */

import type { RedisClient } from "bun"
import type { CachedResponse, IdempotencyStore } from "./store.ts"

export interface RedisIdempotencyOptions {
  /**
   * Default: `Bun.redis`, which reads `REDIS_URL`. Without Bun, pass an object that sends commands
   * to your Redis, for example over HTTP.
   */
  readonly client?: Pick<RedisClient, "get" | "send">
  /** Put in front of every key. Default: `"hyper:idempotency:"`. */
  readonly prefix?: string
}

const UNLOCK = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0`

const RENEW = `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
return 0`

export function redisIdempotency(opts: RedisIdempotencyOptions = {}): IdempotencyStore {
  const client = opts.client ?? Bun.redis
  const prefix = opts.prefix ?? "hyper:idempotency:"
  // A request that outlived its lock mustn't release the one another server or request has taken since.
  const held = new Map<string, string[]>()
  return {
    async get(key) {
      const value = await client.get(`${prefix}response:${key}`)
      return value === null ? undefined : (JSON.parse(value) as CachedResponse)
    },
    async set(key, value, ttlMs) {
      const args = [`${prefix}response:${key}`, JSON.stringify(value), "PX", wholeMs(ttlMs)]
      await client.send("SET", args)
    },
    async lock(key, ttlMs, owner) {
      const token = owner ?? crypto.randomUUID()
      const args = [`${prefix}lock:${key}`, token, "NX", "PX", wholeMs(ttlMs)]
      if ((await client.send("SET", args)) === null) return false
      if (owner === undefined) {
        const list = held.get(key)
        if (list !== undefined) list.push(token)
        else held.set(key, [token])
      }
      return true
    },
    async unlock(key, owner) {
      const token = owner ?? shiftToken(held, key)
      if (token === undefined) return
      await client.send("EVAL", [UNLOCK, "1", `${prefix}lock:${key}`, token])
    },
    async renew(key, ttlMs, owner) {
      const token = owner ?? peekToken(held, key)
      if (token === undefined) return
      await client.send("EVAL", [RENEW, "1", `${prefix}lock:${key}`, token, wholeMs(ttlMs)])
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

/** Redis refuses fractions and anything below 1. */
function wholeMs(ms: number): string {
  return Math.max(1, Math.ceil(ms)).toString()
}
