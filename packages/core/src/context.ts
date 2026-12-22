/**
 * Compact 6-field monomorphic per-request handler context.
 *
 * `query` is cached directly on the instance (no `LazyRequestExtras` allocation
 * for common query-reading handlers); rarely-accessed lazy fields (`url`,
 * `headers`, `responseHeaders`, `cookies`) live in a single nullable `_extra` slot.
 *
 * `ctx` is copied from the app-wide static context on first read. Middleware writes
 * per-request data to it (`ctx.user`, `ctx.session`), so sharing one object would
 * expose one caller's identity to another. Handlers that never read it pay nothing.
 */

import type { AppContext, InternalHandlerCtx } from "./types.ts"
import { parseQueryFromRawUrl } from "./url.ts"

export class LazyRequestExtras {
  url: URL | null = null
  headers: unknown = undefined
  hasHeaders = false
  rh: Headers | null = null
  cookies: import("bun").CookieMap | null = null
}

export const QUERY_UNSET: unknown = {}

export class RequestContext implements InternalHandlerCtx {
  readonly req: Request
  params: Record<string, string>
  body: unknown
  readonly _staticCtx: AppContext
  _ctx: AppContext | null = null
  _query: unknown = QUERY_UNSET
  _extra: LazyRequestExtras | null = null

  constructor(req: Request, params: Record<string, string>, staticCtx: AppContext, body?: unknown) {
    this.req = req
    this.params = params
    this.body = body
    this._staticCtx = staticCtx
  }

  get ctx(): AppContext {
    let c = this._ctx
    if (c === null) {
      c = { ...this._staticCtx }
      this._ctx = c
    }
    return c
  }

  _ensureExtra(): LazyRequestExtras {
    let e = this._extra
    if (e === null) {
      e = new LazyRequestExtras()
      this._extra = e
    }
    return e
  }

  get url(): URL {
    const e = this._ensureExtra()
    let u = e.url
    if (u === null) {
      u = new URL(this.req.url)
      e.url = u
    }
    return u
  }

  get query(): unknown {
    let q = this._query
    if (q === QUERY_UNSET) {
      q = parseQueryFromRawUrl(this.req.url)
      this._query = q
    }
    return q
  }

  get headers(): unknown {
    const e = this._ensureExtra()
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
    const e = this._ensureExtra()
    let rh = e.rh
    if (rh === null) {
      rh = new Headers()
      e.rh = rh
    }
    return rh
  }

  /** Bound on access, so `({ cookies }) => cookies()` works like `c.cookies()`. */
  get cookies(): () => import("bun").CookieMap {
    return () => {
      const e = this._ensureExtra()
      e.cookies ??= new Bun.CookieMap(this.req.headers.get("cookie") ?? "")
      return e.cookies
    }
  }
}
