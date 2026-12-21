/**
 * IdempotencyStore — pluggable cache backend.
 *
 * We ship an in-memory TTL store by default. Production deployments
 * bind a Redis/KeyDB adapter via `.store(...)`.
 */

export interface CachedResponse {
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: string
  readonly createdAt: number
}

export interface IdempotencyStore {
  get(key: string): CachedResponse | undefined | Promise<CachedResponse | undefined>
  set(key: string, value: CachedResponse, ttlMs: number): void | Promise<void>
  /** Returns true if the key was *newly* locked. Used for request-in-flight races. */
  lock(key: string, ttlMs: number): boolean | Promise<boolean>
  unlock(key: string): void | Promise<void>
}

export function memoryStore(): IdempotencyStore {
  const data = new Map<string, { value: CachedResponse; expires: number }>()
  const locks = new Map<string, number>()
  return {
    get(key) {
      const v = data.get(key)
      if (!v) return undefined
      if (v.expires < Date.now()) {
        data.delete(key)
        return undefined
      }
      return v.value
    },
    set(key, value, ttlMs) {
      data.set(key, { value, expires: Date.now() + ttlMs })
    },
    lock(key, ttlMs) {
      const now = Date.now()
      const existing = locks.get(key)
      if (existing && existing >= now) return false
      locks.set(key, now + ttlMs)
      return true
    },
    unlock(key) {
      locks.delete(key)
    },
  }
}
