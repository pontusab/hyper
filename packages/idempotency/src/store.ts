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
  /** Set when `body` is base64-encoded binary data rather than UTF-8 text. */
  readonly encoding?: "base64"
  /** Hash of the request body, compared when the key is used again. Stores must keep it. */
  readonly fingerprint?: string
}

export interface IdempotencyStore {
  get(key: string): CachedResponse | undefined | Promise<CachedResponse | undefined>
  set(key: string, value: CachedResponse, ttlMs: number): void | Promise<void>
  /** Returns true if the key was *newly* locked. Used for request-in-flight races. */
  lock(key: string, ttlMs: number, owner?: string): boolean | Promise<boolean>
  unlock(key: string, owner?: string): void | Promise<void>
  /**
   * Extends a lock while the handler is still running. Without it, a handler slower than
   * `lockMs` can run twice.
   */
  renew?(key: string, ttlMs: number, owner?: string): void | Promise<void>
}

/**
 * Amortized expiry: visits two entries per call through a live `Map` iterator,
 * so abandoned keys are reclaimed without timers or full-map scans.
 */
function createSweeper<V>(
  map: Map<string, V>,
  isExpired: (value: V, now: number) => boolean,
  onDelete?: (key: string, value: V) => void,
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
      if (isExpired(step.value[1], now)) {
        map.delete(step.value[0])
        onDelete?.(step.value[0], step.value[1])
      }
    }
  }
}

/** Rough per-entry bookkeeping cost (map slot, entry object, headers object). */
const ENTRY_OVERHEAD_BYTES = 256

function entryBytes(key: string, value: CachedResponse): number {
  let n = ENTRY_OVERHEAD_BYTES + key.length * 2 + value.body.length * 2
  if (value.fingerprint !== undefined) n += value.fingerprint.length * 2
  for (const k in value.headers) {
    n += (k.length + (value.headers[k]?.length ?? 0)) * 2
  }
  return n
}

export interface MemoryStoreOptions {
  /** Maximum cached responses before oldest entries are evicted. Default: 100_000. */
  readonly maxEntries?: number
  /** Approximate byte budget (keys + headers + bodies). Default: 64 MiB. */
  readonly maxBytes?: number
}

export function memoryStore(opts: MemoryStoreOptions = {}): IdempotencyStore {
  const maxEntries = opts.maxEntries ?? 100_000
  const maxBytes = opts.maxBytes ?? 64 * 1024 * 1024
  const data = new Map<string, { value: CachedResponse; expires: number; size: number }>()
  const locks = new Map<string, { expires: number; owner: string }>()
  const held = new Map<string, string[]>()
  let bytes = 0

  const deleteEntry = (key: string, entry: { size: number }): void => {
    data.delete(key)
    bytes -= entry.size
  }

  const sweepData = createSweeper(
    data,
    (v, now) => v.expires < now,
    (_k, v) => {
      bytes -= v.size
    },
  )
  const sweepLocks = createSweeper(locks, (v, now) => v.expires < now)

  return {
    get(key) {
      const v = data.get(key)
      if (!v) return undefined
      if (v.expires < Date.now()) {
        deleteEntry(key, v)
        return undefined
      }
      return v.value
    },
    set(key, value, ttlMs) {
      const now = Date.now()
      sweepData(now)
      const prev = data.get(key)
      if (prev !== undefined) deleteEntry(key, prev)
      const size = entryBytes(key, value)
      if (size > maxBytes) return
      while (data.size >= maxEntries || bytes + size > maxBytes) {
        const oldest = data.entries().next().value
        if (oldest === undefined) break
        deleteEntry(oldest[0], oldest[1])
      }
      data.set(key, { value, expires: now + ttlMs, size })
      bytes += size
    },
    lock(key, ttlMs, owner) {
      const now = Date.now()
      const existing = locks.get(key)
      if (existing !== undefined && existing.expires >= now) return false
      sweepLocks(now)
      while (locks.size >= maxEntries) {
        const oldestKey = locks.keys().next().value
        if (oldestKey === undefined) break
        locks.delete(oldestKey)
      }
      const token = owner ?? crypto.randomUUID()
      locks.set(key, { expires: now + ttlMs, owner: token })
      if (owner === undefined) {
        const list = held.get(key)
        if (list !== undefined) list.push(token)
        else held.set(key, [token])
      }
      return true
    },
    unlock(key, owner) {
      const token = owner ?? shiftToken(held, key)
      if (token === undefined) return
      const existing = locks.get(key)
      if (existing !== undefined && existing.owner === token) {
        locks.delete(key)
      }
    },
    renew(key, ttlMs, owner) {
      const token = owner ?? peekToken(held, key)
      if (token === undefined) return
      const existing = locks.get(key)
      if (existing !== undefined && existing.owner === token) {
        existing.expires = Date.now() + ttlMs
      }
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
