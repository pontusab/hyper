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

export class RequestContext implements InternalHandlerCtx {
  readonly req: Request
  params: Record<string, string>
  body: unknown
  readonly #staticCtx: AppContext
  #ctx: AppContext | null
  #query: unknown = QUERY_UNSET
  #extra: LazyRequestExtras | null = null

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
    return (this.#extra ??= {
      url: null,
      headers: undefined,
      hasHeaders: false,
      responseHeaders: null,
      cookies: null,
    })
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
    const e = this.#ensureExtra()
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
    return e !== null && (e.responseHeaders !== null || e.cookies !== null)
  }

  /** Discard any staged `responseHeaders` and `cookies()` mutations (e.g., on error paths). */
  clearResponseSideEffects(): void {
    const e = this.#extra
    if (e === null) return
    e.responseHeaders = null
    e.cookies = null
  }

  /**
   * Flush mutated `responseHeaders` and `cookies()` onto `res`, stripping `server`,
   * preserving multi-value `Set-Cookie`, and cloning immutable responses when needed.
   * Clears the staged side effects once applied so subsequent flushes do not duplicate them.
   */
  applyResponseSideEffects(res: Response): Response {
    const e = this.#extra
    if (e === null) return res
    const extra = e.responseHeaders
    const cookies = e.cookies?.toSetCookieHeaders()
    if (extra === null && (!cookies || cookies.length === 0)) return res
    e.responseHeaders = null
    e.cookies = null

    const write = (target: Headers): void => {
      if (extra !== null) copyHeadersSafe(extra, target)
      if (cookies) for (let i = 0; i < cookies.length; i++) target.append("set-cookie", cookies[i]!)
    }
    try {
      write(res.headers)
      return res
    } catch {
      const headers = new Headers(res.headers)
      write(headers)
      return new Response(res.body, { status: res.status, statusText: res.statusText, headers })
    }
  }
}
