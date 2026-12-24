/**
 * Rolling in-memory recorder for recent requests + errors.
 *
 * Used by the dev MCP tools (recent_requests, recent_errors, replay_request).
 * Bounded by a max size so memory stays flat across long dev sessions.
 */

export interface RecordedRequest {
  readonly id: string
  readonly method: string
  readonly path: string
  readonly status: number
  readonly durationMs: number
  readonly startedAt: number
  readonly route?: string
  readonly headers: Record<string, string>
  readonly query: Record<string, string>
  readonly body?: string
}

export interface RecordedError {
  readonly id: string
  readonly method: string
  readonly path: string
  readonly at: number
  readonly message: string
  readonly stack?: string
  readonly route?: string
}

const MAX = 200

class RingBuffer<T> {
  readonly #capacity: number
  readonly #items: Array<T | undefined>
  #head = 0
  #count = 0

  constructor(capacity: number) {
    this.#capacity = capacity
    this.#items = new Array(capacity)
  }

  push(item: T): void {
    this.#items[this.#head] = item
    this.#head = (this.#head + 1) % this.#capacity
    if (this.#count < this.#capacity) this.#count++
  }

  recent(limit = 50): readonly T[] {
    const n = Math.max(0, Math.min(Math.trunc(Number.isFinite(limit) ? limit : 50), this.#count))
    const out: T[] = new Array(n)
    let idx = this.#head - 1
    for (let i = 0; i < n; i++) {
      if (idx < 0) idx = this.#capacity - 1
      out[i] = this.#items[idx]!
      idx--
    }
    return out
  }

  find(predicate: (item: T) => boolean): T | undefined {
    let idx = this.#head - 1
    for (let i = 0; i < this.#count; i++) {
      if (idx < 0) idx = this.#capacity - 1
      const item = this.#items[idx]
      if (item !== undefined && predicate(item)) return item
      idx--
    }
    return undefined
  }

  clear(): void {
    this.#items.fill(undefined)
    this.#head = 0
    this.#count = 0
  }
}

export class DevRecorder {
  readonly #requests = new RingBuffer<RecordedRequest>(MAX)
  readonly #errors = new RingBuffer<RecordedError>(MAX)

  push(r: RecordedRequest): void {
    this.#requests.push(r)
  }
  pushError(e: RecordedError): void {
    this.#errors.push(e)
  }
  requests(limit = 50): readonly RecordedRequest[] {
    return this.#requests.recent(limit)
  }
  errors(limit = 50): readonly RecordedError[] {
    return this.#errors.recent(limit)
  }
  find(id: string): RecordedRequest | undefined {
    return this.#requests.find((item) => item.id === id)
  }
  clear(): void {
    this.#requests.clear()
    this.#errors.clear()
  }
}
