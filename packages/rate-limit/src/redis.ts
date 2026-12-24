/**
 * Redis-backed RateLimitStore, so that several servers share one limit. Uses Bun's
 * built-in client.
 */

import type { RedisClient } from "bun"
import type { RateLimitStore } from "./index.ts"

export interface RedisRateLimitOptions {
  /**
   * Default: `Bun.redis`, which reads `REDIS_URL`. Without Bun, pass an object that sends commands
   * to your Redis, for example over HTTP.
   */
  readonly client?: Pick<RedisClient, "send">
  /** Put in front of every key. Default: `"hyper:rate-limit:"`. */
  readonly prefix?: string
}

// One script, so a crash between the two commands can't leave a count that never resets.
const TAKE = `local n = redis.call('INCR', KEYS[1])
if n == 1 or redis.call('PTTL', KEYS[1]) < 0 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
return {n, redis.call('PTTL', KEYS[1])}`

export function redisRateLimit(opts: RedisRateLimitOptions = {}): RateLimitStore {
  const client = opts.client ?? Bun.redis
  const prefix = opts.prefix ?? "hyper:rate-limit:"
  return {
    async take(key, limit, windowMs) {
      const ms = Math.max(1, Math.ceil(windowMs)).toString()
      const reply = (await client.send("EVAL", [TAKE, "1", prefix + key, ms])) as [number, number]
      const count = Number(reply[0])
      return {
        allowed: count <= limit,
        remaining: Math.max(0, limit - count),
        resetMs: Math.max(0, Number(reply[1])),
      }
    },
  }
}
