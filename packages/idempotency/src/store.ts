/**
 * IdempotencyStore — pluggable cache backend.
 *
 * We ship an in-memory TTL store by default. `/sqlite` survives restarts, and `/redis`
 * is for more than one server.
 */

export interface CachedResponse {
  readonly status: number
  readonly headers: Record<string, string>
  readonly body: string
  readonly createdAt: number
  /** Hash of the request body, compared when the key is used again. Stores must keep it. */
  readonly fingerprint?: string
}

export interface IdempotencyStore {
  get(key: string): CachedResponse | undefined | Promise<CachedResponse | undefined>
  set(key: string, value: CachedResponse, ttlMs: number): void | Promise<void>
  /** Returns true if the key was *newly* locked. Used for request-in-flight races. */
  lock(key: string, ttlMs: number): boolean | Promise<boolean>
  unlock(key: string): void | Promise<void>
  /**
   * Extends a lock while the handler is still running. Without it, a handler slower than
   * `lockMs` can run twice.
   */
  renew?(key: string, ttlMs: number): void | Promise<void>
}

/**
 * Amortized expiry: visits two entries per call through a live `Map` iterator,
 * so abandoned keys are reclaimed without timers or full-map scans.
 */
function createSweeper<V>(
  map: Map<string, V>,
  isExpired: (value: V, now: number) => boolean,
): (now: number) => void {
  let cursor: MapIterator<[string, V]> | null = null
  return (now) => {
    for (let i = 0; i < 2; i++) {
      if (cursor === null) cursor = map.entries()
      const step = cursor.next()
      if (step.done) {
        cursor = null
        return
      }
      if (isExpired(step.value[1], now)) map.delete(step.value[0])
    }
  }
}

export interface MemoryStoreOptions {
  /** Maximum cached responses before oldest entries are evicted. Default: 100_000. */
  readonly maxEntries?: number
}

export function memoryStore(opts: MemoryStoreOptions = {}): IdempotencyStore {
  const maxEntries = opts.maxEntries ?? 100_000
  const data = new Map<string, { value: CachedResponse; expires: number }>()
  const locks = new Map<string, number>()
  const sweepData = createSweeper(data, (v, now) => v.expires < now)
  const sweepLocks = createSweeper(locks, (expires, now) => expires < now)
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
      const now = Date.now()
      sweepData(now)
      if (data.has(key)) data.delete(key)
      while (data.size >= maxEntries) {
        const oldestKey = data.keys().next().value
        if (oldestKey === undefined) break
        data.delete(oldestKey)
      }
      data.set(key, { value, expires: now + ttlMs })
    },
    lock(key, ttlMs) {
      const now = Date.now()
      const existing = locks.get(key)
      if (existing && existing >= now) return false
      sweepLocks(now)
      while (locks.size >= maxEntries) {
        const oldestKey = locks.keys().next().value
        if (oldestKey === undefined) break
        locks.delete(oldestKey)
      }
      locks.set(key, now + ttlMs)
      return true
    },
    unlock(key) {
      locks.delete(key)
    },
    renew(key, ttlMs) {
      if (locks.has(key)) locks.set(key, Date.now() + ttlMs)
    },
  }
}
