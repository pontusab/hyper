/**
 * Typed WebSocket wrapper (`RpcWebSocket`) with `.send()`, `.on()`, `.close()`,
 * and bounded `[Symbol.asyncIterator]()` backpressure protection.
 */

export const DEFAULT_WS_MAX_QUEUE_SIZE = 1_024

export interface RpcWebSocketOptions<ServerMsg = unknown> {
  /** Optional WebSocket subprotocol(s) negotiated during handshake. */
  readonly protocols?: string | readonly string[]
  /** Maximum buffered messages in the async iterator or pre-open send queue (default: 1,024). */
  readonly maxQueueSize?: number
  /** Custom `WebSocket` constructor (defaults to `globalThis.WebSocket`). */
  readonly WebSocket?: typeof WebSocket
  /** Optional custom frame decoder (defaults to JSON parsing with raw-text fallback). */
  readonly decode?: (raw: unknown) => ServerMsg
  /** Optional `AbortSignal` that closes the WebSocket when aborted. */
  readonly signal?: AbortSignal
}

export interface RpcWebSocketEventMap<ServerMsg> {
  readonly open: Event
  readonly message: ServerMsg
  readonly close: CloseEvent
  readonly error: Event
}

interface PendingNext<T> {
  readonly resolve: (result: IteratorResult<T>) => void
  readonly reject: (err: unknown) => void
}

function defaultDecodeWsFrame<ServerMsg>(raw: unknown): ServerMsg {
  if (typeof raw !== "string") return raw as ServerMsg
  try {
    return JSON.parse(raw) as ServerMsg
  } catch {
    return raw as ServerMsg
  }
}

type WsSendable = string | Blob | BufferSource

function encodeWsFrame(msg: unknown): WsSendable {
  if (
    typeof msg === "string" ||
    msg instanceof ArrayBuffer ||
    ArrayBuffer.isView(msg) ||
    msg instanceof Blob
  ) {
    return msg as WsSendable
  }
  return JSON.stringify(msg) ?? "null"
}

/**
 * Typed client WebSocket returned by `api.<route>.subscribe(opts?)`.
 *
 * Supports event listeners (`.on()`), typed `.send()`, and `for await (const msg of ws)`
 * with a hard `maxQueueSize` cap so a fast server cannot exhaust client memory.
 */
export class RpcWebSocket<
  ClientMsg = unknown,
  ServerMsg = unknown,
> implements AsyncIterable<ServerMsg> {
  readonly #ws: WebSocket
  readonly #maxQueueSize: number
  readonly #decode: (raw: unknown) => ServerMsg
  readonly #openListeners = new Set<(ev: Event) => void>()
  readonly #messageListeners = new Set<(msg: ServerMsg) => void>()
  readonly #closeListeners = new Set<(ev: CloseEvent) => void>()
  readonly #errorListeners = new Set<(ev: Event) => void>()
  readonly #pendingOut: WsSendable[] = []
  #opened = false
  #hadError = false
  #closed = false
  #terminalError: Error | null = null
  #iterState: {
    readonly queue: ServerMsg[]
    readonly waiters: PendingNext<ServerMsg>[]
    error: Error | null
    done: boolean
  } | null = null

  constructor(url: string, opts: RpcWebSocketOptions<ServerMsg> = {}) {
    const maxQueueSize = opts.maxQueueSize ?? DEFAULT_WS_MAX_QUEUE_SIZE
    if (!Number.isInteger(maxQueueSize) || maxQueueSize <= 0) {
      throw new Error("ws: maxQueueSize must be a positive integer")
    }
    const WS = opts.WebSocket ?? globalThis.WebSocket
    if (typeof WS !== "function") {
      throw new Error("ws: global WebSocket is not available; pass a WebSocket constructor")
    }
    this.#maxQueueSize = maxQueueSize
    this.#decode = opts.decode ?? defaultDecodeWsFrame<ServerMsg>

    const protocols = opts.protocols
    this.#ws =
      protocols === undefined
        ? new WS(url)
        : new WS(url, typeof protocols === "string" ? protocols : [...protocols])

    this.#ws.addEventListener("open", (ev) => {
      this.#opened = true
      this.#flushPendingOut()
      for (const fn of this.#openListeners) fn(ev)
    })

    this.#ws.addEventListener("message", (ev) => {
      if (this.#closed) return
      let decoded: ServerMsg
      try {
        decoded = this.#decode((ev as MessageEvent).data)
      } catch (cause) {
        const err =
          cause instanceof Error
            ? cause
            : new Error("ws: failed to decode incoming frame", { cause })
        this.#failConnection(err, 4007, "Invalid message frame")
        return
      }
      this.#pushToIterator(decoded)
      for (const fn of this.#messageListeners) fn(decoded)
    })

    this.#ws.addEventListener("error", (ev) => {
      this.#hadError = true
      for (const fn of this.#errorListeners) fn(ev)
    })

    let onAbort: (() => void) | undefined
    if (opts.signal) {
      if (opts.signal.aborted) {
        this.close()
      } else {
        onAbort = () => this.close()
        opts.signal.addEventListener("abort", onAbort, { once: true })
      }
    }

    this.#ws.addEventListener("close", (ev) => {
      if (onAbort && opts.signal) opts.signal.removeEventListener("abort", onAbort)
      const closeEv = ev as CloseEvent
      const userClosed = this.#closed
      this.#closed = true
      this.#pendingOut.length = 0
      if (!userClosed && !this.#opened && this.#terminalError === null) {
        this.#terminalError = new Error(
          `ws: connection failed before open (code ${closeEv.code}${closeEv.reason ? `: ${closeEv.reason}` : ""})`,
        )
      } else if (
        !userClosed &&
        this.#hadError &&
        closeEv.code === 1006 &&
        this.#terminalError === null
      ) {
        this.#terminalError = new Error("ws: connection closed abnormally")
      }
      this.#finishIterator()
      for (const fn of this.#closeListeners) fn(closeEv)
      this.#openListeners.clear()
      this.#messageListeners.clear()
      this.#errorListeners.clear()
      this.#closeListeners.clear()
    })
  }

  /** Underlying native `WebSocket` instance. */
  get raw(): WebSocket {
    return this.#ws
  }

  /** Current `WebSocket.readyState` (`0` CONNECTING, `1` OPEN, `2` CLOSING, `3` CLOSED). */
  get readyState(): number {
    return this.#ws.readyState
  }

  /** Send a typed message. Frames sent while `CONNECTING` are buffered (up to `maxQueueSize`) and flushed on open. */
  send(msg: ClientMsg): void {
    const ready = this.#ws.readyState
    if (ready === 2 || ready === 3 || this.#closed) {
      throw new Error("ws: cannot send on a closing or closed WebSocket")
    }
    const frame = encodeWsFrame(msg)
    if (ready === 0) {
      if (this.#pendingOut.length >= this.#maxQueueSize) {
        throw new Error(`ws: outgoing pre-open queue exceeded maxQueueSize (${this.#maxQueueSize})`)
      }
      this.#pendingOut.push(frame)
      return
    }
    this.#ws.send(frame)
  }

  /** Subscribe to `"open" | "message" | "close" | "error"`. Returns an unsubscribe callback. */
  on<K extends keyof RpcWebSocketEventMap<ServerMsg>>(
    event: K,
    listener: (payload: RpcWebSocketEventMap<ServerMsg>[K]) => void,
  ): () => void {
    if (event === "open") {
      const fn = listener as (ev: Event) => void
      this.#openListeners.add(fn)
      return () => this.#openListeners.delete(fn)
    }
    if (event === "message") {
      const fn = listener as (msg: ServerMsg) => void
      this.#messageListeners.add(fn)
      return () => this.#messageListeners.delete(fn)
    }
    if (event === "close") {
      const fn = listener as (ev: CloseEvent) => void
      this.#closeListeners.add(fn)
      return () => this.#closeListeners.delete(fn)
    }
    const fn = listener as (ev: Event) => void
    this.#errorListeners.add(fn)
    return () => this.#errorListeners.delete(fn)
  }

  /** Close the WebSocket connection cleanly. */
  close(code?: number, reason?: string): void {
    this.#closed = true
    this.#pendingOut.length = 0
    if (this.#ws.readyState === 0 || this.#ws.readyState === 1) {
      this.#ws.close(code, reason)
    }
  }

  [Symbol.dispose](): void {
    this.close()
  }

  [Symbol.asyncIterator](): AsyncIterableIterator<ServerMsg> {
    if (this.#iterState !== null) {
      throw new Error("ws: only one active async iterator per RpcWebSocket is supported")
    }
    const state = {
      queue: [] as ServerMsg[],
      waiters: [] as PendingNext<ServerMsg>[],
      error: this.#terminalError,
      done: this.#closed,
    }
    this.#iterState = state

    const cleanup = () => {
      state.done = true
      state.queue.length = 0
      while (state.waiters.length > 0) {
        state.waiters.shift()!.resolve({ value: undefined, done: true })
      }
      if (this.#iterState === state) this.#iterState = null
    }

    const iterator: AsyncIterableIterator<ServerMsg> = {
      next: (): Promise<IteratorResult<ServerMsg>> => {
        if (state.queue.length > 0) {
          return Promise.resolve({ value: state.queue.shift()!, done: false })
        }
        if (state.error !== null) {
          const err = state.error
          state.error = null
          cleanup()
          return Promise.reject(err)
        }
        if (state.done) {
          cleanup()
          return Promise.resolve({ value: undefined, done: true })
        }
        return new Promise<IteratorResult<ServerMsg>>((resolve, reject) => {
          state.waiters.push({ resolve, reject })
        })
      },
      return: (): Promise<IteratorResult<ServerMsg>> => {
        cleanup()
        return Promise.resolve({ value: undefined, done: true })
      },
      throw: (err?: unknown): Promise<IteratorResult<ServerMsg>> => {
        cleanup()
        return Promise.reject(err)
      },
      [Symbol.asyncIterator]() {
        return iterator
      },
    }
    return iterator
  }

  #flushPendingOut(): void {
    while (this.#pendingOut.length > 0 && this.#ws.readyState === 1) {
      this.#ws.send(this.#pendingOut.shift()!)
    }
  }

  #failConnection(err: Error, closeCode: number, closeReason: string): void {
    this.#terminalError = err
    const state = this.#iterState
    if (state !== null) {
      state.done = true
      state.queue.length = 0
      if (state.waiters.length > 0) {
        state.error = null
        while (state.waiters.length > 0) {
          state.waiters.shift()!.reject(err)
        }
      } else {
        state.error = err
      }
    }
    if (this.#errorListeners.size > 0) {
      const ev =
        typeof ErrorEvent === "function"
          ? new ErrorEvent("error", { error: err, message: err.message })
          : new Event("error")
      for (const fn of this.#errorListeners) fn(ev)
    }
    this.close(closeCode, closeReason)
  }

  #pushToIterator(msg: ServerMsg): void {
    const state = this.#iterState
    if (state === null || state.done) return
    if (state.waiters.length > 0) {
      state.waiters.shift()!.resolve({ value: msg, done: false })
      return
    }
    if (state.queue.length >= this.#maxQueueSize) {
      const overflowErr = new Error(
        `ws: incoming message queue exceeded maxQueueSize (${this.#maxQueueSize})`,
      )
      this.#failConnection(overflowErr, 4008, "Client message queue overflow")
      return
    }
    state.queue.push(msg)
  }

  #finishIterator(): void {
    const state = this.#iterState
    if (state === null) return
    state.done = true
    if (state.error === null && this.#terminalError !== null) {
      state.error = this.#terminalError
    }
    while (state.waiters.length > 0) {
      const waiter = state.waiters.shift()!
      if (state.error !== null) {
        const err = state.error
        state.error = null
        waiter.reject(err)
      } else {
        waiter.resolve({ value: undefined, done: true })
      }
    }
  }
}
