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

export class DevRecorder {
  #requests: Array<RecordedRequest | undefined> = new Array(MAX)
  #reqHead = 0
  #reqCount = 0
  #errors: Array<RecordedError | undefined> = new Array(MAX)
  #errHead = 0
  #errCount = 0

  push(r: RecordedRequest): void {
    this.#requests[this.#reqHead] = r
    this.#reqHead = (this.#reqHead + 1) % MAX
    if (this.#reqCount < MAX) this.#reqCount++
  }
  pushError(e: RecordedError): void {
    this.#errors[this.#errHead] = e
    this.#errHead = (this.#errHead + 1) % MAX
    if (this.#errCount < MAX) this.#errCount++
  }
  requests(limit = 50): readonly RecordedRequest[] {
    const n = limit < this.#reqCount ? limit : this.#reqCount
    const out: RecordedRequest[] = new Array(n)
    let idx = this.#reqHead - 1
    for (let i = 0; i < n; i++) {
      if (idx < 0) idx = MAX - 1
      out[i] = this.#requests[idx]!
      idx--
    }
    return out
  }
  errors(limit = 50): readonly RecordedError[] {
    const n = limit < this.#errCount ? limit : this.#errCount
    const out: RecordedError[] = new Array(n)
    let idx = this.#errHead - 1
    for (let i = 0; i < n; i++) {
      if (idx < 0) idx = MAX - 1
      out[i] = this.#errors[idx]!
      idx--
    }
    return out
  }
  find(id: string): RecordedRequest | undefined {
    let idx = this.#reqHead - 1
    for (let i = 0; i < this.#reqCount; i++) {
      if (idx < 0) idx = MAX - 1
      const item = this.#requests[idx]
      if (item !== undefined && item.id === id) return item
      idx--
    }
    return undefined
  }
  clear(): void {
    this.#requests.fill(undefined)
    this.#reqHead = 0
    this.#reqCount = 0
    this.#errors.fill(undefined)
    this.#errHead = 0
    this.#errCount = 0
  }
}
