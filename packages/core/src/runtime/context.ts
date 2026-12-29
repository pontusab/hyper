/**
 * Monomorphic per-request handler context with lazy URL/query/header materialization
 * and counter-gated per-request `ctx` overrides for in-process `invoke()`.
 */

import { createCookieMap } from "@hyper/core/platform"
import { copyHeadersSafe } from "../http/response.ts"
import { parseQueryFromRawUrl } from "../http/url.ts"
import type { CookieMapLike } from "../platform/types.ts"
import { withMutableHeaders } from "../security/defaults.ts"
import { type AppContext, type InternalHandlerCtx, toAppContext } from "../types.ts"
import {
  getRequestContextExtras,
  overlayRequestContext,
  setRequestContextExtras,
} from "./request-extras.ts"
import { EMPTY_APP_CTX } from "./plugins.ts"

export type DeferredTask = () => void | Promise<unknown>

/** Per-request upper bound on queued `defer()` callbacks to prevent unbounded memory growth. */
export const MAX_DEFERRED_PER_REQUEST = 64

interface LazyRequestExtras {
  url: URL | null
  headers: unknown
  hasHeaders: boolean
  responseHeaders: Headers | null
  cookies: CookieMapLike | null
  deferred: DeferredTask[] | null
  deferredFlushed: boolean
  deferFn: ((fn: DeferredTask) => void) | null
}

const QUERY_UNSET: unknown = {}
const FINALIZED: unique symbol = Symbol()

export type DeferredTracker =
  ((p: Promise<void>) => void) | { waitUntil(p: Promise<unknown>): void }

// Counter fast-path avoids any WeakMap lookup on normal production traffic.
let activeContextOverrides = 0
let contextOverrides: WeakMap<Request, AppContext> | null = null
let deferredTrackers: WeakMap<Request, DeferredTracker> | null = null
let originalRequests: WeakMap<Request, Request> | null = null

/**
 * Return the root incoming `Request` for any request derived via `deriveRequest()`
 * (`rawBody: true`, `app.mount()`, auth/webhook adapters), or `req` itself if unchanged.
 */
export function originalRequest(req: Request): Request {
  return originalRequests?.get(req) ?? req
}

/**
 * Attach a per-request deferred-task tracker (such as Cloudflare Workers'
 * `executionCtx`, passed directly with zero closure allocation).
 * Remains `null` with zero hot-path overhead when unused.
 */
export function setDeferredTracker(req: Request, track: DeferredTracker): void {
  ;(deferredTrackers ??= new WeakMap()).set(req, track)
}

/** Keep the same invocation's bindings, deferred tracker, and `invoke()` context overrides on a derived request. */
export function inheritBodyContext(source: Request, derived: Request): void {
  if (source === derived) return
  const root = originalRequests?.get(source) ?? source
  ;(originalRequests ??= new WeakMap()).set(derived, root)
  const extras = getRequestContextExtras(source)
  if (extras !== undefined) setRequestContextExtras(derived, extras)
  const tracker = deferredTrackers?.get(source)
  if (tracker !== undefined) setDeferredTracker(derived, tracker)
  if (activeContextOverrides > 0) {
    const override = contextOverrides?.get(source)
    if (override !== undefined) contextOverrides!.set(derived, override)
  }
}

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
  // Stores `Headers` directly when only `responseHeaders` is touched, or `FINALIZED`
  // once response finalization runs (avoiding `LazyRequestExtras` allocation while keeping
  // `RequestContext` within 7 fields).
  #extra: Headers | LazyRequestExtras | typeof FINALIZED | null = null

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
    if (e !== null && e !== FINALIZED && !(e instanceof Headers)) return e
    const box: LazyRequestExtras = {
      url: null,
      headers: undefined,
      hasHeaders: false,
      responseHeaders: e instanceof Headers ? e : null,
      cookies: null,
      deferred: null,
      deferredFlushed: e === FINALIZED,
      deferFn: null,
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
    if (this.#ctx !== null) return this.#ctx
    const base = this.#staticCtx === EMPTY_APP_CTX ? toAppContext({}) : { ...this.#staticCtx }
    return (this.#ctx = overlayRequestContext(base, this.req))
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
    return (this.#ensureExtra().responseHeaders ??= new Headers())
  }

  get cookies(): () => CookieMapLike {
    return () => {
      const e = this.#ensureExtra()
      return (e.cookies ??= createCookieMap(this.req.headers.get("cookie") ?? ""))
    }
  }

  get defer(): (fn: DeferredTask) => void {
    const e = this.#ensureExtra()
    return (e.deferFn ??= (fn: DeferredTask) => {
      if (typeof fn !== "function") throw new TypeError("defer() expects a function")
      if (e.deferredFlushed) throw new Error("defer() called after response finalized")
      const list = (e.deferred ??= [])
      if (list.length >= MAX_DEFERRED_PER_REQUEST) {
        throw new Error(`defer() limit exceeded (${MAX_DEFERRED_PER_REQUEST})`)
      }
      list.push(fn)
    })
  }

  /** Fast check avoiding response header flushing when neither `responseHeaders` nor `cookies()` was touched. */
  get hasResponseSideEffects(): boolean {
    const e = this.#extra
    return (
      e !== null &&
      e !== FINALIZED &&
      (e instanceof Headers || e.responseHeaders !== null || e.cookies !== null)
    )
  }

  /** Single-branch fast-path guard: true when headers, cookies, or deferred tasks need flushing. */
  get hasPendingWork(): boolean {
    const e = this.#extra
    return (
      e !== null &&
      e !== FINALIZED &&
      (e instanceof Headers ||
        e.responseHeaders !== null ||
        e.cookies !== null ||
        e.deferred !== null)
    )
  }

  /** Drain queued `defer()` tasks non-blockingly in FIFO order and mark the request finalized. */
  flushDeferred(track?: (p: Promise<void>) => void): void {
    const e = this.#extra
    if (e === null || e instanceof Headers) {
      this.#extra = FINALIZED
      return
    }
    if (e === FINALIZED) return
    e.deferredFlushed = true
    const tasks = e.deferred
    if (tasks === null) return
    e.deferred = null
    const run = Promise.resolve().then(async () => {
      for (const task of tasks) {
        try {
          await task()
        } catch (err) {
          console.error("hyper: deferred task failed", err)
        }
      }
    })
    const extrasWait = getRequestContextExtras(this.req)?.executionCtx as
      { waitUntil?(promise: Promise<unknown>): void } | undefined
    if (typeof extrasWait?.waitUntil === "function") {
      extrasWait.waitUntil(run)
    } else {
      const reqTracker = deferredTrackers !== null ? deferredTrackers.get(this.req) : undefined
      if (reqTracker !== undefined) {
        if (typeof reqTracker === "function") reqTracker(run)
        else reqTracker.waitUntil(run)
      }
    }
    track?.(run)
  }

  /** Discard any staged `responseHeaders` and `cookies()` mutations (e.g., on error paths). */
  clearResponseSideEffects(): void {
    const e = this.#extra
    if (e === null || e === FINALIZED) return
    if (e instanceof Headers) {
      this.#extra = null
      return
    }
    e.responseHeaders = null
    e.cookies = null
  }

  #drainSideEffects(): [Headers | null, readonly string[] | undefined] | null {
    const e = this.#extra
    if (e === null || e === FINALIZED) return null
    const extra = e instanceof Headers ? ((this.#extra = null), e) : e.responseHeaders
    const cookies = e instanceof Headers ? undefined : takeCookies(e)
    if (extra === null && cookies === undefined) return null
    if (!(e instanceof Headers)) e.responseHeaders = null
    return [extra, cookies]
  }

  /**
   * Consume staged `responseHeaders` and `cookies()` into a single `Headers` instance
   * cloned from `base` in native C++, ready to pass directly into `new Response(body, { headers })`.
   */
  takeHeadersForResponse(base: Headers): Headers | null {
    const drained = this.#drainSideEffects()
    if (drained === null) return null
    const headers = new Headers(base)
    writeResponseSideEffects(headers, drained[0], drained[1])
    return headers
  }

  /**
   * Flush mutated `responseHeaders` and `cookies()` onto `res`, stripping `server`,
   * preserving multi-value `Set-Cookie`, and cloning immutable responses when needed.
   * Clears the staged side effects once applied so subsequent flushes do not duplicate them.
   */
  applyResponseSideEffects(res: Response): Response {
    const drained = this.#drainSideEffects()
    if (drained === null) return res
    return withMutableHeaders(res, (h) => writeResponseSideEffects(h, drained[0], drained[1]))
  }
}
