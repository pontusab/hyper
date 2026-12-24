/**
 * Redis-backed CacheStore, shared by several servers. Uses Bun's built-in client.
 */

import type { RedisClient } from "bun"
import type { CacheEntry, CacheStore } from "./index.ts"

export interface RedisCacheOptions {
  /**
   * Default: `Bun.redis`, which reads `REDIS_URL`. Without Bun, pass an object that sends commands
   * to your Redis, for example over HTTP.
   */
  readonly client?: Pick<RedisClient, "get" | "send">
  /** Put in front of every key. Default: `"hyper:cache:"`. */
  readonly prefix?: string
}

export function redisCache(opts: RedisCacheOptions = {}): CacheStore {
  const client = opts.client ?? Bun.redis
  const prefix = opts.prefix ?? "hyper:cache:"
  return {
    async get(key) {
      const value = await client.get(prefix + key)
      if (value === null) return undefined
      const { body, ...rest } = JSON.parse(value) as Omit<CacheEntry, "body"> & { body: string }
      return { ...rest, body: new Uint8Array(Buffer.from(body, "base64")) }
    },
    async set(key, value, ttlMs = 86_400_000) {
      const entry = JSON.stringify({ ...value, body: Buffer.from(value.body).toString("base64") })
      const ms = Math.max(1, Math.ceil(ttlMs)).toString()
      await client.send("SET", [prefix + key, entry, "PX", ms])
    },
  }
}
