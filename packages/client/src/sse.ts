/**
 * SSE subscribe helper.
 *
 *   for await (const event of subscribe("/events", { baseUrl })) { ... }
 */

export interface SubscribeOptions {
  readonly baseUrl?: string
  readonly headers?: Record<string, string>
  readonly signal?: AbortSignal
  readonly fetch?: typeof fetch
}

export async function* subscribe(
  path: string,
  opts: SubscribeOptions = {},
): AsyncGenerator<{ type: string; data: string; id?: string }> {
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
  if (!res.body) throw new Error("sse: empty response body")

  const decoder = new TextDecoder()
  const reader = res.body.getReader()
  let buf = ""
  // Lines may end in \r\n, and a chunk may end between the two.
  let heldReturn = ""
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      const text = heldReturn + decoder.decode(value, { stream: true })
      heldReturn = text.endsWith("\r") ? "\r" : ""
      buf += text.slice(0, text.length - heldReturn.length).replace(/\r\n?/g, "\n")
      let idx = buf.indexOf("\n\n")
      while (idx >= 0) {
        const raw = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        const event = parseSseEvent(raw)
        if (event !== null) yield event
        idx = buf.indexOf("\n\n")
      }
    }
  } finally {
    // Otherwise the server keeps sending to a loop that has ended.
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/** `null` for a block without data, such as a keep-alive comment. */
function parseSseEvent(raw: string): { type: string; data: string; id?: string } | null {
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
  return { type, data: dataLines.join("\n"), ...(id !== undefined && { id }) }
}
