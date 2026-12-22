/**
 * Route builder — the fluent, immutable DX surface.
 *
 * Every chain step returns a new builder with an updated type state.
 * `.handle(fn)` closes the builder and produces a `Route` value.
 */

import type { PathParams } from "./hyper.ts"
import type { Middleware } from "./middleware.ts"
import { applyMiddleware, compileRouteChain } from "./middleware.ts"
import { PREBAKED_JSON_HEADERS } from "./response.ts"
import type { StandardSchemaV1 } from "./standard-schema.ts"
import type { HandlerReturn, HttpMethod, Route, RouteHandler, RouteMeta } from "./types.ts"

export interface BuilderState {
  params?: StandardSchemaV1
  query?: StandardSchemaV1
  body?: StandardSchemaV1
  headers?: StandardSchemaV1
  meta: RouteMeta
  middleware: readonly Middleware[]
  errors?: Record<string, StandardSchemaV1>
  responses?: Record<number, StandardSchemaV1>
  throws?: Record<number, StandardSchemaV1>
}

export type InferIn<S> = S extends StandardSchemaV1<infer _I, infer O> ? O : unknown

export interface HandlerCtx<
  Params = unknown,
  Query = unknown,
  Body = unknown,
  HeadersT = unknown,
  Ctx extends import("./types.ts").AppContext = import("./types.ts").AppContext,
> {
  readonly req: Request
  readonly url: URL
  readonly params: Params
  readonly query: Query
  readonly body: Body
  readonly headers: HeadersT
  readonly cookies: () => import("bun").CookieMap
  /** Decorated app context — `ctx.log`, `ctx.db`, etc. */
  readonly ctx: Ctx
}

/** A Route that can also be invoked as a plain async function. */
export interface CallableRoute<
  M extends HttpMethod = HttpMethod,
  Params = unknown,
  Query = unknown,
  Body = unknown,
  HeadersT = unknown,
  Output = unknown,
> extends Route<M> {
  readonly callable: (input: {
    params?: Params
    query?: Query
    body?: Body
    headers?: HeadersT
    req?: Request
    ctx?: import("./types.ts").AppContext
  }) => Promise<Output>
}

export class RouteBuilder<
  M extends HttpMethod = HttpMethod,
  Params = unknown,
  Query = unknown,
  Body = unknown,
  HeadersT = unknown,
> {
  readonly #method: M
  readonly #path: string
  readonly #state: BuilderState

  constructor(method: M, path: string, state: BuilderState = { meta: {}, middleware: [] }) {
    this.#method = method
    this.#path = path
    this.#state = state
  }

  params<S extends StandardSchemaV1>(
    schema: S,
  ): RouteBuilder<M, InferIn<S>, Query, Body, HeadersT> {
    return new RouteBuilder(this.#method, this.#path, { ...this.#state, params: schema })
  }

  query<S extends StandardSchemaV1>(
    schema: S,
  ): RouteBuilder<M, Params, InferIn<S>, Body, HeadersT> {
    return new RouteBuilder(this.#method, this.#path, { ...this.#state, query: schema })
  }

  body<S extends StandardSchemaV1>(
    schema: S,
  ): RouteBuilder<M, Params, Query, InferIn<S>, HeadersT> {
    return new RouteBuilder(this.#method, this.#path, { ...this.#state, body: schema })
  }

  headers<S extends StandardSchemaV1>(schema: S): RouteBuilder<M, Params, Query, Body, InferIn<S>> {
    return new RouteBuilder(this.#method, this.#path, { ...this.#state, headers: schema })
  }

  meta(meta: RouteMeta): RouteBuilder<M, Params, Query, Body, HeadersT> {
    return new RouteBuilder(this.#method, this.#path, {
      ...this.#state,
      meta: { ...this.#state.meta, ...meta },
    })
  }

  /** Mark deprecated — emits Sunset header + OpenAPI + client JSDoc. */
  deprecated(
    opts: boolean | { reason?: string; sunset?: Date | string } = true,
  ): RouteBuilder<M, Params, Query, Body, HeadersT> {
    let value: RouteMeta["deprecated"]
    if (typeof opts === "boolean") {
      value = opts
    } else {
      const out: { reason?: string; sunset?: string } = {}
      if (opts.reason !== undefined) out.reason = opts.reason
      if (opts.sunset !== undefined) {
        out.sunset = opts.sunset instanceof Date ? opts.sunset.toUTCString() : opts.sunset
      }
      value = out
    }
    const nextHeaders: Record<string, string> = { ...(this.#state.meta.headers ?? {}) }
    if (typeof value === "object" && value?.sunset) {
      nextHeaders.Sunset = value.sunset
    } else if (value === true) {
      nextHeaders.Deprecation = "true"
    }
    return new RouteBuilder(this.#method, this.#path, {
      ...this.#state,
      meta: { ...this.#state.meta, deprecated: value, headers: nextHeaders },
    })
  }

  /** Tag this route with a version string (header or URL prefix routed). */
  version(v: string): RouteBuilder<M, Params, Query, Body, HeadersT> {
    return new RouteBuilder(this.#method, this.#path, {
      ...this.#state,
      meta: { ...this.#state.meta, version: v },
    })
  }

  /** Add an example — surfaced in OpenAPI, MCP few-shot, client JSDoc, tests. */
  example(ex: import("./types.ts").RouteExample): RouteBuilder<M, Params, Query, Body, HeadersT> {
    return new RouteBuilder(this.#method, this.#path, {
      ...this.#state,
      meta: {
        ...this.#state.meta,
        examples: [...(this.#state.meta.examples ?? []), ex],
      },
    })
  }

  /** Per-route timeout in milliseconds (overrides `security.requestTimeoutMs`). */
  timeout(ms: number): RouteBuilder<M, Params, Query, Body, HeadersT> {
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error(`route.timeout(${ms}): must be a non-negative finite number of milliseconds`)
    }
    return new RouteBuilder(this.#method, this.#path, {
      ...this.#state,
      meta: { ...this.#state.meta, timeoutMs: ms },
    })
  }

  /** Largest body this route accepts (overrides `security.bodyLimitBytes`). */
  bodyLimit(bytes: number): RouteBuilder<M, Params, Query, Body, HeadersT> {
    if (!Number.isFinite(bytes) || bytes < 0) {
      throw new Error(`route.bodyLimit(${bytes}): must be a non-negative number of bytes`)
    }
    return new RouteBuilder(this.#method, this.#path, {
      ...this.#state,
      meta: { ...this.#state.meta, bodyLimitBytes: bytes },
    })
  }

  /** Leave the body unread, so the handler can stream `req.body`. */
  rawBody(): RouteBuilder<M, Params, Query, Body, HeadersT> {
    return new RouteBuilder(this.#method, this.#path, {
      ...this.#state,
      meta: { ...this.#state.meta, rawBody: true },
    })
  }

  /**
   * Short-circuit to a constant Response. Mounted natively on `Bun.serve({ routes })`
   * so Bun's Rust HTTP layer serves it directly with zero JS execution. With middleware
   * attached it runs as a normal handler instead, so that auth still applies.
   */
  staticResponse(res: Response): Route<M> {
    const method = this.#method
    const path = this.#path
    const state = this.#state
    return applyMiddleware(
      {
        method,
        path,
        meta: state.meta,
        handler: () => res.clone(),
        kind: "static",
        staticResponse: res,
      },
      state.middleware,
      path,
    )
  }

  /**
   * Short-circuit to a pre-serialized JSON Response with Hyper's secure-by-default
   * headers baked in. Served directly from Bun's native Rust HTTP loop at 0 JS cost.
   */
  staticJson(body: unknown, status = 200): Route<M> {
    return this.staticResponse(
      new Response(JSON.stringify(body), { status, headers: PREBAKED_JSON_HEADERS }),
    )
  }

  /** Mark the route as a React Server Action. */
  actionable(): RouteBuilder<M, Params, Query, Body, HeadersT> {
    return new RouteBuilder(this.#method, this.#path, {
      ...this.#state,
      meta: { ...this.#state.meta, action: true },
    })
  }

  use(mw: Middleware): RouteBuilder<M, Params, Query, Body, HeadersT> {
    return new RouteBuilder(this.#method, this.#path, {
      ...this.#state,
      middleware: [...this.#state.middleware, mw],
    })
  }

  /**
   * Declare what the route returns, per HTTP status. Used by OpenAPI and the generated
   * client; the response itself isn't validated.
   */
  responses(map: Record<number, StandardSchemaV1>): RouteBuilder<M, Params, Query, Body, HeadersT> {
    return new RouteBuilder(this.#method, this.#path, {
      ...this.#state,
      responses: { ...(this.#state.responses ?? {}), ...map },
    })
  }

  /** Declare thrown error shapes per HTTP status (declared-throws contract). */
  throws(map: Record<number, StandardSchemaV1>): RouteBuilder<M, Params, Query, Body, HeadersT> {
    return new RouteBuilder(this.#method, this.#path, {
      ...this.#state,
      throws: { ...(this.#state.throws ?? {}), ...map },
    })
  }

  /** Declare named-code error catalog. */
  errors(map: Record<string, StandardSchemaV1>): RouteBuilder<M, Params, Query, Body, HeadersT> {
    return new RouteBuilder(this.#method, this.#path, {
      ...this.#state,
      errors: { ...(this.#state.errors ?? {}), ...map },
    })
  }

  handle(
    fn: (ctx: HandlerCtx<Params, Query, Body, HeadersT>) => Promise<HandlerReturn> | HandlerReturn,
  ): CallableRoute<M, Params, Query, Body, HeadersT, HandlerReturn> {
    const state = this.#state
    const method = this.#method
    const path = this.#path
    const hasMiddleware = state.middleware.length > 0

    // Bind directly when middleware is empty so `fn.length === 0` stays visible to the compiler.
    let handler: RouteHandler
    if (!hasMiddleware) {
      handler = fn as unknown as RouteHandler
    } else {
      handler = compileRouteChain(state.middleware, fn as unknown as RouteHandler, path)
    }

    const middlewareTags: string[] = []
    for (const mw of state.middleware) {
      const tag = (mw as unknown as { __hyperTag?: string }).__hyperTag
      if (typeof tag === "string") middlewareTags.push(tag)
    }

    const r: CallableRoute<M, Params, Query, Body, HeadersT, HandlerReturn> = {
      method,
      path,
      ...(state.params !== undefined && { params: state.params }),
      ...(state.query !== undefined && { query: state.query }),
      ...(state.body !== undefined && { body: state.body }),
      ...(state.headers !== undefined && { headers: state.headers }),
      meta: state.meta,
      handler,
      ...(state.responses !== undefined && { responses: state.responses }),
      ...(state.throws !== undefined && { throws: state.throws }),
      ...(state.errors !== undefined && { errors: state.errors }),
      ...(middlewareTags.length > 0 && { middlewareTags }),
      kind: "fn",
      callable: async (input) => {
        const req = input.req ?? new Request(`http://local${path}`, { method })
        return fn({
          req,
          url: new URL(req.url),
          params: (input.params ?? {}) as Params,
          query: (input.query ?? {}) as Query,
          body: (input.body ?? undefined) as Body,
          headers: (input.headers ?? {}) as HeadersT,
          cookies: () => new Bun.CookieMap(req.headers.get("cookie") ?? ""),
          ctx: (input.ctx ?? {}) as unknown as import("./types.ts").AppContext,
        })
      },
    }
    return r
  }
}

export const route: {
  get: <P extends string>(path: P) => RouteBuilder<"GET", PathParams<P>>
  post: <P extends string>(path: P) => RouteBuilder<"POST", PathParams<P>>
  put: <P extends string>(path: P) => RouteBuilder<"PUT", PathParams<P>>
  patch: <P extends string>(path: P) => RouteBuilder<"PATCH", PathParams<P>>
  delete: <P extends string>(path: P) => RouteBuilder<"DELETE", PathParams<P>>
  head: <P extends string>(path: P) => RouteBuilder<"HEAD", PathParams<P>>
  options: <P extends string>(path: P) => RouteBuilder<"OPTIONS", PathParams<P>>
  lazy: <R extends Route>(loader: () => Promise<{ default: R } | R>) => Promise<R>
} = {
  get: <P extends string>(path: P) => new RouteBuilder<"GET", PathParams<P>>("GET", path),
  post: <P extends string>(path: P) => new RouteBuilder<"POST", PathParams<P>>("POST", path),
  put: <P extends string>(path: P) => new RouteBuilder<"PUT", PathParams<P>>("PUT", path),
  patch: <P extends string>(path: P) => new RouteBuilder<"PATCH", PathParams<P>>("PATCH", path),
  delete: <P extends string>(path: P) => new RouteBuilder<"DELETE", PathParams<P>>("DELETE", path),
  head: <P extends string>(path: P) => new RouteBuilder<"HEAD", PathParams<P>>("HEAD", path),
  options: <P extends string>(path: P) =>
    new RouteBuilder<"OPTIONS", PathParams<P>>("OPTIONS", path),
  lazy: async <R extends Route>(loader: () => Promise<{ default: R } | R>): Promise<R> => {
    const mod = await loader()
    if (mod && typeof mod === "object" && "default" in mod) {
      return (mod as { default: R }).default
    }
    return mod as R
  },
}
