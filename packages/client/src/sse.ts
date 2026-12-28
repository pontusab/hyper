/**
 * SSE stream parsing and standalone `subscribe()` helper.
 *
 *   for await (const event of subscribe("/events", { baseUrl })) { ... }
 */

export const DEFAULT_MAX_EVENT_BYTES = 1_048_576

export interface ClientSseEvent<T = string> {
  readonly type: string
  readonly data: T
  readonly id?: string
}

export interface ParseSseOptions {
  /** Maximum buffered size for an SSE event in bytes (default: 1 MiB). */
  readonly maxEventBytes?: number
  /** Force JSON decoding (`true`) or raw text (`false`). Defaults to `x-hyper-sse-encoding: json`. */
  readonly json?: boolean
}

export interface SubscribeOptions {
  readonly baseUrl?: string
  readonly headers?: Record<string, string>
  readonly signal?: AbortSignal
  readonly fetch?: typeof fetch
  /** Maximum buffered size for an SSE event in bytes (default: 1 MiB). */
  readonly maxEventBytes?: number
}

/**
 * Parse a streaming `text/event-stream` `Response` with CRLF normalization,
 * bounded `maxEventBytes` buffering, keep-alive filtering, and `reader.cancel()` teardown.
 */
export async function* parseSseStream<T = string>(
  res: Response,
  opts: ParseSseOptions = {},
): AsyncGenerator<ClientSseEvent<T>> {
  const maxEventBytes = opts.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES
  if (!Number.isFinite(maxEventBytes) || maxEventBytes <= 0) {
    await res.body?.cancel().catch(() => {})
    throw new Error("sse: maxEventBytes must be a positive finite number")
  }
  if (!res.body) throw new Error("sse: empty response body")

  const decodeJson = opts.json ?? res.headers.get("x-hyper-sse-encoding") === "json"
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const reader = res.body.getReader()
  let buf = ""
  let bufBytes = 0
  // Lines may end in \r\n, and a chunk may end between the two.
  let heldReturn = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        const tail = (heldReturn + decoder.decode()).replace(/\r\n?/g, "\n")
        if (tail.length > 0) {
          buf += tail
          bufBytes += encoder.encode(tail).byteLength
          let idx = buf.indexOf("\n\n")
          let drained = false
          while (idx >= 0) {
            drained = true
            const raw = buf.slice(0, idx)
            if (encoder.encode(raw).byteLength > maxEventBytes) {
              throw new Error(`sse: event exceeded maxEventBytes (${maxEventBytes})`)
            }
            buf = buf.slice(idx + 2)
            const event = parseSseEvent<T>(raw, decodeJson)
            if (event !== null) yield event
            idx = buf.indexOf("\n\n")
          }
          if (drained) {
            bufBytes = buf.length === 0 ? 0 : encoder.encode(buf).byteLength
          }
          if (bufBytes > maxEventBytes) {
            throw new Error(`sse: event exceeded maxEventBytes (${maxEventBytes})`)
          }
        }
        break
      }
      const text = heldReturn + decoder.decode(value, { stream: true })
      heldReturn = text.endsWith("\r") ? "\r" : ""
      const chunk = text.slice(0, text.length - heldReturn.length).replace(/\r\n?/g, "\n")
      buf += chunk
      bufBytes += encoder.encode(chunk).byteLength
      let idx = buf.indexOf("\n\n")
      let drained = false
      while (idx >= 0) {
        drained = true
        const raw = buf.slice(0, idx)
        if (encoder.encode(raw).byteLength > maxEventBytes) {
          throw new Error(`sse: event exceeded maxEventBytes (${maxEventBytes})`)
        }
        buf = buf.slice(idx + 2)
        const event = parseSseEvent<T>(raw, decodeJson)
        if (event !== null) yield event
        idx = buf.indexOf("\n\n")
      }
      if (drained) {
        bufBytes = buf.length === 0 ? 0 : encoder.encode(buf).byteLength
      }
      if (bufBytes > maxEventBytes) {
        throw new Error(`sse: event exceeded maxEventBytes (${maxEventBytes})`)
      }
    }
  } finally {
    // Otherwise the server keeps sending to a loop that has ended.
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export async function* subscribe(
  path: string,
  opts: SubscribeOptions = {},
): AsyncGenerator<ClientSseEvent<string>> {
  const maxEventBytes = opts.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES
  if (!Number.isFinite(maxEventBytes) || maxEventBytes <= 0) {
    throw new Error("sse: maxEventBytes must be a positive finite number")
  }
  const url = opts.baseUrl
    ? `${opts.baseUrl.replace(/\/+$/, "")}${path.startsWith("/") ? path : `/${path}`}`
    : path
  const fetchImpl = opts.fetch ?? globalThis.fetch.bind(globalThis)
  const res = await fetchImpl(url, {
    headers: { accept: "text/event-stream", ...opts.headers },
    ...(opts.signal ? { signal: opts.signal } : {}),
  })
  if (!res.ok) {
    await res.body?.cancel()
    throw Object.assign(new Error(`sse: HTTP ${res.status}`), { status: res.status })
  }
  yield* parseSseStream<string>(res, { maxEventBytes, json: false })
}

/** `null` for a block without data, such as a keep-alive comment. */
function parseSseEvent<T>(raw: string, decodeJson: boolean): ClientSseEvent<T> | null {
  let type = "message"
  const dataLines: string[] = []
  let id: string | undefined
  for (const line of raw.split("\n")) {
    if (!line || line.startsWith(":")) continue
    const colon = line.indexOf(":")
    const k = colon < 0 ? line : line.slice(0, colon)
    const v = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "")
    if (k === "event") type = v
    else if (k === "data") dataLines.push(v)
    else if (k === "id") id = v
  }
  if (dataLines.length === 0) return null
  const rawData = dataLines.join("\n")
  let data: unknown = rawData
  if (decodeJson) {
    try {
      data = JSON.parse(rawData)
    } catch (cause) {
      throw new Error(`sse: failed to parse JSON event data`, { cause })
    }
  }
  return { type, data: data as T, ...(id !== undefined && { id }) }
}
