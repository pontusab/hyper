/**
 * Lazy Web Standard `Response` (`instanceof Response === true`) shared between
 * `platform/node.ts` and `adapters/node.ts` so Node HTTP flushes Hyper text/JSON
 * responses synchronously without undici `Response` or `ReadableStream` overhead.
 *
 * Zero global monkey-patching. Tree-shaken out of Bun and Cloudflare `workerd` bundles.
 */

export interface NodeFlatHeaders {
  readonly list: readonly string[]
  readonly contentType: string | null
  /** Set when `content-type` is the sole header (no `content-length` or SSE). */
  readonly singleContentType: string | null
  /** Pre-built header record when all header keys are unique (no repeated `set-cookie`). */
  readonly record: Readonly<Record<string, string>> | null
  readonly hasContentLength: boolean
  readonly isEventStream: boolean
}

export interface NodeFastWrite {
  readonly status: number
  readonly body: string
  readonly flat: NodeFlatHeaders
}

const NODE_RAW_BODY: unique symbol = Symbol("hyper.node.rawBody")

interface TaggedResponse extends Response {
  [NODE_RAW_BODY]?: string
}

const TEXT_PLAIN_CT = "text/plain;charset=UTF-8"
const JSON_CT = "application/json; charset=utf-8"

const DEFAULT_TEXT_FLAT: NodeFlatHeaders = {
  list: ["content-type", TEXT_PLAIN_CT],
  contentType: TEXT_PLAIN_CT,
  singleContentType: TEXT_PLAIN_CT,
  record: { "content-type": TEXT_PLAIN_CT },
  hasContentLength: false,
  isEventStream: false,
}

const DEFAULT_JSON_FLAT: NodeFlatHeaders = {
  list: ["content-type", JSON_CT],
  contentType: JSON_CT,
  singleContentType: JSON_CT,
  record: { "content-type": JSON_CT },
  hasContentLength: false,
  isEventStream: false,
}

let flatHeaderCache: WeakMap<object, NodeFlatHeaders> | null = null
let responseProtoLinked = false

function ensureResponseProto(): void {
  if (responseProtoLinked) return
  responseProtoLinked = true
  Object.setPrototypeOf(NodeFastResponse.prototype, Response.prototype)
}

function asResponse(res: NodeFastResponse): Response {
  return res as unknown as Response
}

function buildFlatFromPairs(pairs: readonly string[]): NodeFlatHeaders {
  const list: string[] = []
  const record: Record<string, string> = {}
  let unique = true
  let contentType: string | null = null
  let hasContentLength = false
  let isEventStream = false

  for (let i = 0; i < pairs.length; i += 2) {
    const key = pairs[i]!.toLowerCase()
    if (key === "server") continue
    const value = pairs[i + 1]!
    if (key === "content-length") hasContentLength = true
    else if (key === "content-type") {
      contentType = value
      if (value.startsWith("text/event-stream")) isEventStream = true
    }
    if (key === "set-cookie" || Object.hasOwn(record, key)) unique = false
    else record[key] = value
    list.push(key, value)
  }

  const singleContentType =
    list.length === 2 && list[0] === "content-type" && !hasContentLength && !isEventStream
      ? list[1]!
      : null

  return {
    list,
    contentType,
    singleContentType,
    record: unique ? record : null,
    hasContentLength,
    isEventStream,
  }
}

function flattenHeadersInit(
  headers: HeadersInit | undefined,
  fallback: NodeFlatHeaders,
): NodeFlatHeaders {
  if (headers === undefined) return fallback
  const pairs: string[] = []
  if (headers instanceof Headers) {
    headers.forEach((value, key) => {
      if (key !== "server" && key !== "set-cookie") pairs.push(key, value)
    })
    if (headers.has("set-cookie")) {
      for (const cookie of headers.getSetCookie()) pairs.push("set-cookie", cookie)
    }
  } else if (Array.isArray(headers)) {
    for (let i = 0; i < headers.length; i++) {
      const pair = headers[i]!
      pairs.push(pair[0], pair[1])
    }
  } else {
    for (const [k, v] of Object.entries(headers)) {
      if (v !== undefined) pairs.push(k, v)
    }
  }
  return buildFlatFromPairs(pairs)
}

function cachedFlatHeaders(
  init: ResponseInit | undefined,
  fallback: NodeFlatHeaders,
): NodeFlatHeaders {
  const key = init?.headers
  if (key !== undefined && typeof key === "object") {
    const cache = (flatHeaderCache ??= new WeakMap())
    const hit = cache.get(key)
    if (hit !== undefined) return hit
    const flat = flattenHeadersInit(key, fallback)
    cache.set(key, flat)
    return flat
  }
  return flattenHeadersInit(key, fallback)
}

function bodyConsumedError(): Promise<never> {
  return Promise.reject(new TypeError("Body has already been consumed."))
}

function isInvalidStringBodyStatus(status: number): boolean {
  return status < 200 || status > 599 || status === 204 || status === 205 || status === 304
}

/**
 * Lazy Web Standard `Response` backed by a serialized UTF-8 string.
 * Materializes a native `Response` only when `.headers`, `.body`, or `.formData()` is accessed.
 */
export class NodeFastResponse {
  readonly #body: string
  readonly #init: ResponseInit | undefined
  readonly #status: number
  readonly #flat: NodeFlatHeaders
  #native: Response | null = null
  #bodyUsed = false

  constructor(body: string, init: ResponseInit | undefined, status: number, flat: NodeFlatHeaders) {
    this.#body = body
    this.#init = init
    this.#status = status
    this.#flat = flat
  }

  #materialize(): Response {
    if (this.#native === null) {
      this.#native =
        this.#init === undefined ? new Response(this.#body) : new Response(this.#body, this.#init)
    }
    return this.#native
  }

  #readString<T>(
    fromNative: (res: Response) => Promise<T>,
    fromBody: (body: string) => T,
  ): Promise<T> {
    if (this.#bodyUsed) return bodyConsumedError()
    if (this.#native !== null) return fromNative(this.#native)
    this.#bodyUsed = true
    try {
      return Promise.resolve(fromBody(this.#body))
    } catch (err) {
      return Promise.reject(err)
    }
  }

  /** Fast-write payload when headers are untouched and body is unread. */
  readFastWrite(): NodeFastWrite | undefined {
    if (this.#native !== null || this.#bodyUsed) return undefined
    return { status: this.#status, body: this.#body, flat: this.#flat }
  }

  /** Raw UTF-8 string payload even after `.headers` was materialized, while body is unread. */
  readRawBody(): string | undefined {
    if (this.#bodyUsed || (this.#native !== null && this.#native.bodyUsed)) return undefined
    return this.#body
  }

  get status(): number {
    return this.#native !== null ? this.#native.status : this.#status
  }

  get ok(): boolean {
    const s = this.status
    return s >= 200 && s < 300
  }

  get statusText(): string {
    return this.#native !== null ? this.#native.statusText : (this.#init?.statusText ?? "")
  }

  get type(): ResponseType {
    return this.#native !== null ? this.#native.type : "default"
  }

  get url(): string {
    return this.#native !== null ? this.#native.url : ""
  }

  get redirected(): boolean {
    return this.#native !== null ? this.#native.redirected : false
  }

  get headers(): Headers {
    return this.#materialize().headers
  }

  get bodyUsed(): boolean {
    return this.#bodyUsed || (this.#native !== null && this.#native.bodyUsed)
  }

  get body(): ReadableStream<Uint8Array<ArrayBuffer>> | null {
    const native = this.#materialize()
    if (this.#bodyUsed && native.body !== null && !native.bodyUsed) {
      void native.body.cancel().catch(() => {})
    }
    return native.body
  }

  text(): Promise<string> {
    return this.#readString(
      (res) => res.text(),
      (body) => body,
    )
  }

  json(): Promise<unknown> {
    return this.#readString(
      (res) => res.json(),
      (body) => JSON.parse(body) as unknown,
    )
  }

  arrayBuffer(): Promise<ArrayBuffer> {
    return this.#readString(
      (res) => res.arrayBuffer(),
      (body) => {
        const buf = Buffer.from(body, "utf8")
        return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer
      },
    )
  }

  bytes(): Promise<Uint8Array<ArrayBuffer>> {
    return this.#readString(
      (res) => res.bytes(),
      (body) => {
        const buf = Buffer.from(body, "utf8")
        const out = new Uint8Array(buf.byteLength)
        out.set(buf)
        return out
      },
    )
  }

  blob(): Promise<Blob> {
    return this.#readString(
      (res) => res.blob(),
      (body) => new Blob([body], { type: this.#flat.contentType ?? "" }),
    )
  }

  formData(): Promise<FormData> {
    if (this.#bodyUsed && this.#native === null) return bodyConsumedError()
    return this.#materialize().formData()
  }

  clone(): Response {
    if (this.bodyUsed) {
      throw new TypeError("Cannot clone a Response whose body has already been used.")
    }
    if (this.#native !== null) {
      const cloned = this.#native.clone()
      ;(cloned as TaggedResponse)[NODE_RAW_BODY] = this.#body
      return cloned
    }
    return asResponse(new NodeFastResponse(this.#body, this.#init, this.#status, this.#flat))
  }
}

/** Construct a lazy Node text response. */
export function createNodeTextResponse(
  body: string,
  init: ResponseInit,
  useDefaultInit = false,
): Response {
  ensureResponseProto()
  if (useDefaultInit)
    return asResponse(new NodeFastResponse(body, undefined, 200, DEFAULT_TEXT_FLAT))
  const status = init.status ?? 200
  if (isInvalidStringBodyStatus(status)) return new Response(body, init)
  return asResponse(
    new NodeFastResponse(body, init, status, cachedFlatHeaders(init, DEFAULT_TEXT_FLAT)),
  )
}

/** Construct a lazy Node JSON response from an already-serialized string. */
export function createNodeJsonResponse(
  serialized: string,
  init: ResponseInit,
  useDefaultInit = false,
): Response {
  ensureResponseProto()
  if (useDefaultInit)
    return asResponse(new NodeFastResponse(serialized, init, 200, DEFAULT_JSON_FLAT))
  const status = init.status ?? 200
  if (isInvalidStringBodyStatus(status)) return new Response(serialized, init)
  return asResponse(
    new NodeFastResponse(serialized, init, status, cachedFlatHeaders(init, DEFAULT_JSON_FLAT)),
  )
}

/** Read fast-write data for an unmodified `NodeFastResponse`. */
export function readNodeFastWrite(res: Response): NodeFastWrite | undefined {
  return res instanceof NodeFastResponse ? res.readFastWrite() : undefined
}

/** Read the raw UTF-8 body hint from either `NodeFastResponse` or a tagged clone. */
export function readNodeRawBody(res: Response): string | undefined {
  if (res instanceof NodeFastResponse) return res.readRawBody()
  if (res.bodyUsed) return undefined
  return (res as TaggedResponse)[NODE_RAW_BODY]
}

/** Copy Node raw-body hints onto a cloned `Response`. */
export function copyNodeResponseTags(from: Response, to: Response): Response {
  const raw = readNodeRawBody(from)
  if (raw !== undefined) (to as TaggedResponse)[NODE_RAW_BODY] = raw
  return to
}
