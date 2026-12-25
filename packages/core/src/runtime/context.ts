/**
 * Monomorphic per-request handler context with lazy URL/query/header materialization
 * and counter-gated per-request `ctx` overrides for in-process `invoke()`.
 */

import type { CookieMap } from "bun"
import { copyHeadersSafe } from "../http/response.ts"
import { parseQueryFromRawUrl } from "../http/url.ts"
import type { AppContext, InternalHandlerCtx } from "../types.ts"

interface LazyRequestExtras {
  url: URL | null
  headers: unknown
  hasHeaders: boolean
  responseHeaders: Headers | null
  cookies: CookieMap | null
}

const QUERY_UNSET: unknown = {}

// Counter fast-path avoids any WeakMap lookup on normal production traffic.
let activeContextOverrides = 0
let contextOverrides: WeakMap<Request, AppContext> | null = null

export function hasContextOverrides(): boolean {
  return activeContextOverrides > 0
}

export function getRequestContextOverride(req: Request): AppContext | undefined {
  return activeContextOverrides > 0 ? contextOverrides?.get(req) : undefined
}

/** Run `fn` with an explicit `ctx` overlay bound strictly to `req`'s object identity. */
export async function withRequestContextOverride<T>(
  req: Request,
  extra: AppContext,
  fn: () => T | Promise<T>,
): Promise<T> {
  const map = (contextOverrides ??= new WeakMap())
  map.set(req, extra)
  activeContextOverrides++
  try {
    return await fn()
  } finally {
    map.delete(req)
    activeContextOverrides--
  }
}

function writeResponseSideEffects(
  target: Headers,
  extra: Headers | null,
  cookies: readonly string[] | undefined,
): void {
  if (extra !== null) copyHeadersSafe(extra, target)
  if (cookies) {
    for (let i = 0; i < cookies.length; i++) target.append("set-cookie", cookies[i]!)
  }
}

function takeCookies(e: LazyRequestExtras): string[] | undefined {
  if (e.cookies === null) return undefined
  const list = e.cookies.toSetCookieHeaders()
  e.cookies = null
  return list.length > 0 ? list : undefined
}

export class RequestContext implements InternalHandlerCtx {
  readonly req: Request
  params: Record<string, string>
  body: unknown
  readonly #staticCtx: AppContext
  #ctx: AppContext | null
  #query: unknown = QUERY_UNSET
  // Stores `Headers` directly when only `responseHeaders` is touched (avoiding
  // `LazyRequestExtras` allocation while keeping `RequestContext` within 7 fields).
  #extra: Headers | LazyRequestExtras | null = null

  constructor(
    req: Request,
    params: Record<string, string>,
    staticCtx: AppContext,
    body?: unknown,
    ownedCtx?: AppContext,
  ) {
    this.req = req
    this.params = params
    this.body = body
    this.#staticCtx = staticCtx
    this.#ctx = ownedCtx ?? null
  }

  #ensureExtra(): LazyRequestExtras {
    const e = this.#extra
    if (e !== null && !(e instanceof Headers)) return e
    const box: LazyRequestExtras = {
      url: null,
      headers: undefined,
      hasHeaders: false,
      responseHeaders: e,
      cookies: null,
    }
    this.#extra = box
    return box
  }

  setParsedQuery(value: unknown): void {
    this.#query = value
  }

  setParsedHeaders(value: unknown): void {
    const e = this.#ensureExtra()
    e.headers = value
    e.hasHeaders = true
  }

  get ctx(): AppContext {
    return (this.#ctx ??= { ...this.#staticCtx })
  }

  get url(): URL {
    const e = this.#ensureExtra()
    return (e.url ??= new URL(this.req.url))
  }

  get query(): unknown {
    if (this.#query === QUERY_UNSET) this.#query = parseQueryFromRawUrl(this.req.url)
    return this.#query
  }

  get headers(): unknown {
    const e = this.#ensureExtra()
    if (!e.hasHeaders) {
      const out: Record<string, string> = {}
      this.req.headers.forEach((v, k) => {
        out[k] = v
      })
      e.headers = out
      e.hasHeaders = true
    }
    return e.headers
  }

  get responseHeaders(): Headers {
    const e = this.#extra
    if (e === null) {
      const h = new Headers()
      this.#extra = h
      return h
    }
    if (e instanceof Headers) return e
    return (e.responseHeaders ??= new Headers())
  }

  get cookies(): () => CookieMap {
    return () => {
      const e = this.#ensureExtra()
      return (e.cookies ??= new Bun.CookieMap(this.req.headers.get("cookie") ?? ""))
    }
  }

  /** Fast check avoiding response header flushing when neither `responseHeaders` nor `cookies()` was touched. */
  get hasResponseSideEffects(): boolean {
    const e = this.#extra
    if (e === null) return false
    return e instanceof Headers || e.responseHeaders !== null || e.cookies !== null
  }

  /** Discard any staged `responseHeaders` and `cookies()` mutations (e.g., on error paths). */
  clearResponseSideEffects(): void {
    const e = this.#extra
    if (e === null) return
    if (e instanceof Headers) {
      this.#extra = null
      return
    }
    e.responseHeaders = null
    e.cookies = null
  }

  /**
   * Consume staged `responseHeaders` and `cookies()` into a single `Headers` instance
   * ready to pass directly into `new Response(body, { headers })`.
   * When `base` is provided, clones it in native C++ and layers user headers on top.
   */
  takeHeadersForResponse(base?: Headers, defaultContentType?: string): Headers | null {
    const e = this.#extra
    if (e === null) return null
    const extra = e instanceof Headers ? ((this.#extra = null), e) : e.responseHeaders
    const cookies = e instanceof Headers ? undefined : takeCookies(e)
    if (extra === null && cookies === undefined) return null
    if (!(e instanceof Headers)) e.responseHeaders = null

    if (base !== undefined) {
      const headers = new Headers(base)
      writeResponseSideEffects(headers, extra, cookies)
      return headers
    }
    const headers = extra ?? new Headers()
    headers.delete("server")
    if (defaultContentType !== undefined && !headers.has("content-type")) {
      headers.set("content-type", defaultContentType)
    }
    if (cookies !== undefined) writeResponseSideEffects(headers, null, cookies)
    return headers
  }

  /**
   * Flush mutated `responseHeaders` and `cookies()` onto `res`, stripping `server`,
   * preserving multi-value `Set-Cookie`, and cloning immutable responses when needed.
   * Clears the staged side effects once applied so subsequent flushes do not duplicate them.
   */
  applyResponseSideEffects(res: Response): Response {
    const e = this.#extra
    if (e === null) return res
    const extra = e instanceof Headers ? ((this.#extra = null), e) : e.responseHeaders
    const cookies = e instanceof Headers ? undefined : takeCookies(e)
    if (extra === null && cookies === undefined) return res
    if (!(e instanceof Headers)) e.responseHeaders = null

    try {
      writeResponseSideEffects(res.headers, extra, cookies)
      return res
    } catch {
      const headers = new Headers(res.headers)
      writeResponseSideEffects(headers, extra, cookies)
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
    }
  }
}
