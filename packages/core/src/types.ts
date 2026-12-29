/**
 * Cross-cutting core contracts and declaration-merging surfaces for `@hyper/core`.
 *
 * Domain-specific types live in their owning domain (`security/`, `runtime/`,
 * `http/`, `schema/`, `tooling/`) and are re-exported from `index.ts`.
 */

import type { HTMLBundle, WebSocketHandler } from "bun"
import type { ReadBodyOptions } from "./http/request.ts"
import type { WsServerOptions, WsSocketData } from "./http/ws.ts"
import type { CookieMapLike } from "./platform/types.ts"
import type { RequestContext } from "./runtime/context.ts"
import type { PreparedRoute, RuntimeConfig } from "./runtime/dispatch.ts"
import type { BootedState, HyperPlugin } from "./runtime/plugins.ts"
import type {
  SchemaValidationError,
  StandardSchemaV1,
  StandardSchemaV1Props,
} from "./schema/standard.ts"
import type { SecurityDefaults } from "./security/defaults.ts"
import type { HyperError } from "./security/error.ts"
import type { ErrorFormatter } from "./security/problem.ts"

/** HTTP verbs supported by Hyper's router and route builder. */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS"

/**
 * Consumer-augmentable app context populated by `decorate()`, `derive()`, and plugins via:
 * `declare module "@hyper/core" { interface AppContext { db: Db } }`.
 *
 * Kept as an empty interface (not `Record<string, unknown>`) so declaration merging
 * enforces augmented fields strictly in consumer handlers.
 */
export interface AppContext {}

/** Named error-code catalog augmentable via declaration merging. */
export interface ErrorRegistry {}

/** Per-route example surfaced to OpenAPI, MCP few-shot prompts, client JSDoc, and `runExamples()`. */
export interface RouteExample {
  readonly name: string
  readonly input?: {
    readonly params?: Record<string, unknown>
    readonly query?: Record<string, unknown>
    readonly body?: unknown
    readonly headers?: Record<string, unknown>
  }
  readonly output?: {
    readonly status?: number
    readonly body?: unknown
  }
}

/** Per-route metadata (OpenAPI, MCP, auth tags, response headers, limits). */
export interface RouteMeta {
  readonly name?: string
  readonly summary?: string
  readonly description?: string
  readonly tags?: readonly string[]
  readonly mcp?: false | { readonly description: string; readonly [k: string]: unknown }
  readonly internal?: boolean
  readonly csrf?: boolean
  readonly authEndpoint?: boolean
  readonly headers?: Record<string, string>
  readonly deprecated?: boolean | { readonly reason?: string; readonly sunset?: string }
  readonly version?: string
  readonly action?: boolean
  readonly timeoutMs?: number
  readonly bodyLimitBytes?: number
  readonly rawBody?: boolean
  /** Override the HTTP status returned for schema validation failures on this route (400–499). */
  readonly validationErrorStatus?: number
  readonly examples?: readonly RouteExample[]
  readonly [k: string]: unknown
}

/** Extract the validated output type from any Standard Schema v1 value. */
export type Infer<S> = S extends StandardSchemaV1<unknown, infer O> ? O : unknown

/** Marker for `Bun.file(...)` and compatible streamable file values. */
export interface BunFileLike {
  readonly stream: () => ReadableStream
  readonly type?: string
  readonly size?: number
  readonly name?: string
}

/** Values a route handler may return directly (coerced into an HTTP `Response`). */
export type HandlerReturn =
  Response | BunFileLike | object | string | number | boolean | null | ReadableStream | undefined

/** Runtime body-parsing capability attached by body-bearing verbs (`post`/`put`/`patch`/`delete`). */
export interface BodyRuntime {
  readonly parseBody: (req: Request, opts: ReadBodyOptions) => Promise<unknown>
  readonly limitReq: (req: Request, maxBytes: number) => Request
  readonly fastJsonPost: (
    cr: PreparedRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    rt: RuntimeConfig,
    staticCtx: AppContext,
    socketFramed?: boolean,
  ) => Response | Promise<Response> | null
  readonly lifecycleJsonPost: (
    cr: PreparedRoute,
    params: Record<string, string>,
    req: Request,
    rt: RuntimeConfig,
    ctx: AppContext,
    onDone: (ictx: RequestContext, out: HandlerReturn) => Response | Promise<Response>,
    onError: (err: unknown, ictx?: RequestContext) => Response | Promise<Response>,
    ctxOwned?: boolean,
  ) => Response | Promise<Response> | null
  readonly compileJsonPost: (
    cr: PreparedRoute,
    rt: RuntimeConfig,
    bodyStandard: StandardSchemaV1Props<unknown, unknown> | null,
    isParam: boolean,
    warmBooted: BootedState | null,
    getBooted: () => BootedState | null,
    bootForRequest: (
      req: Request,
      https: boolean,
      onReady: (booted: BootedState) => Response | Promise<Response>,
    ) => Response | Promise<Response>,
    dispatchWithScope: (
      cr: PreparedRoute,
      params: Record<string, string>,
      req: Request,
      https: boolean,
      booted: BootedState,
      socketFramed?: boolean,
    ) => Response | Promise<Response>,
  ) => BunRouteHandler
}

/** Runtime WebSocket upgrade capability attached by `Hyper.ws()`. */
export interface WebSocketRuntime {
  readonly createHandler: (
    opts?: WsServerOptions,
    defaultMaxPayloadBytes?: number,
  ) => WebSocketHandler<WsSocketData>
  readonly bindServer: (req: Request, server: unknown) => void
}

/** Optional runtime capabilities attached at route-definition time so unused engines tree-shake. */
export interface RouteCapabilities {
  readonly body?: BodyRuntime
  readonly ws?: WebSocketRuntime
}

/** Compiled route consumed by `app()`, `Router`, and manifest projections. */
export interface Route<M extends HttpMethod = HttpMethod> {
  readonly method: M
  readonly path: string
  readonly params?: StandardSchemaV1
  readonly query?: StandardSchemaV1
  readonly body?: StandardSchemaV1
  readonly headers?: StandardSchemaV1
  readonly meta: RouteMeta
  readonly handler: RouteHandler
  readonly responses?: Record<number, StandardSchemaV1>
  readonly throws?: Record<number, StandardSchemaV1>
  readonly errors?: Record<string, StandardSchemaV1>
  readonly kind: "fn" | "static"
  readonly staticResponse?: Response
  readonly middlewareTags?: readonly string[]
  readonly capabilities?: RouteCapabilities
}

/** Normalized internal handler invoked by the dispatch pipeline. */
export type RouteHandler = (ctx: InternalHandlerCtx) => Promise<HandlerReturn> | HandlerReturn

/** Per-request handler context (`url`, `query`, `headers`, `responseHeaders`, and `defer` materialize lazily). */
export interface InternalHandlerCtx {
  readonly req: Request
  readonly url: URL
  readonly params: Record<string, string>
  readonly query: unknown
  readonly headers: unknown
  readonly body: unknown
  readonly ctx: AppContext
  readonly cookies: () => CookieMapLike
  readonly responseHeaders: Headers
  readonly defer: (fn: () => void | Promise<unknown>) => void
}

/** Structural contract implemented by `GroupBuilder` for `AppConfig.groups`. */
export interface GroupConfigEntry {
  toRouteGroup(): RouteGroup
}

/** Collection of routes sharing a normalized path prefix. */
export interface RouteGroup {
  readonly prefix: string
  readonly routes: readonly Route[]
}

/** Nested record of routes or sub-routers for typed-client trees. */
export interface PlainRouterConfig {
  readonly [key: string]: Route | PlainRouterConfig
}

/** Bun HTML bundle produced by `import index from "./index.html"`. */
export type HtmlBundleLike = HTMLBundle

/** Optional runtime capability attached by `Hyper.page()` / `page()` so API-only `app()` tree-shakes page code. */
export interface PageRuntime {
  readonly validatePages: (
    pages: readonly PageEntry[],
    routes: readonly Route[],
  ) => readonly PageEntry[]
  readonly matchPage: (pages: readonly PageEntry[], pathname: string) => PageEntry | null
  readonly pageFetchResponse: (page: PageEntry, isHead: boolean) => Response
  readonly mountPagesOnBunRoutes: (
    map: BunRoutes,
    pages: readonly PageEntry[],
    routePaths: readonly string[],
    fetchFallback: BunRouteHandler,
  ) => void
}

/** A mounted Bun `HTMLBundle` page entry registered via `Hyper.page()` or `page()`. */
export interface PageEntry {
  readonly path: string
  readonly bundle: HtmlBundleLike
  readonly runtime?: PageRuntime
}

/** `Bun.serve` development mode options (enables HMR / React Fast Refresh and browser console streaming). */
export type BunDevelopmentOptions =
  | boolean
  | {
      readonly hmr?: boolean
      readonly console?: boolean
      readonly chromeDevToolsAutomaticWorkspaceFolders?: boolean
    }

/** Arguments passed to `onValidationError` before `request.onError` and `formatError` run. */
export interface ValidationErrorArgs {
  readonly error: SchemaValidationError | HyperError
  readonly req: Request
  readonly ctx: AppContext | undefined
  readonly route: Route
}

/**
 * Pre-`onError` hook for input validation and body-parse failures
 * (`SchemaValidationError`, `invalid_json`, `invalid_form_data`, `prototype_pollution_rejected`,
 * `json_too_deep`, `too_many_form_fields`).
 *
 * - Return a `HyperError` to replace the error observed by `request.onError` and `formatError`.
 * - Return a `Response` for a custom wire shape (still finalized with security headers, route
 *   `headers`, and `onResponse`; `request.onError` receives a sanitized `HyperError`).
 * - Return `undefined` to fall back to Hyper's default handling.
 */
export type ValidationErrorHandler = (
  args: ValidationErrorArgs,
) => HyperError | Response | undefined | Promise<HyperError | Response | undefined>

/** Configuration passed to `app()`. */
export interface AppConfig {
  readonly routes?: readonly Route[]
  readonly groups?: readonly (GroupConfigEntry | RouteGroup)[]
  readonly router?: PlainRouterConfig
  /** Mounted Bun `HTMLBundle` frontend entrypoints served natively by `Bun.serve({ routes })`. */
  readonly pages?: readonly PageEntry[]
  /** Overrides merged onto `DEFAULT_SECURITY` (body/JSON/server guards always on; pass `STRICT_SECURITY` for headers, HSTS, method-override, and 30 s timeout). */
  readonly security?: Partial<SecurityDefaults>
  /** Plugins installed in registration order (including `defineEnv()`, `decorate()`, `derive()`). */
  readonly plugins?: readonly HyperPlugin[]
  /** Custom error wire formatter (e.g. `problemJson()` for RFC 9457). */
  readonly formatError?: ErrorFormatter
  /** Default HTTP status for schema validation failures (400–499). Default: `400`. */
  readonly validationErrorStatus?: number
  /** Pre-`onError` hook for sanitizing or mapping validation and body-parse errors. */
  readonly onValidationError?: ValidationErrorHandler
  /** Server-level WebSocket resource limits when `.ws()` routes are registered. */
  readonly websocket?: WsServerOptions
}

/** One mounted-route handler in `Bun.serve({ routes })`. */
export type BunRouteHandler = (req: Request, server?: unknown) => Response | Promise<Response>

/** One mounted-route value in `Bun.serve({ routes })`. */
export type BunRouteValue =
  | Response
  | HtmlBundleLike
  | Partial<Record<HttpMethod, Response | BunRouteHandler>>
  | BunRouteHandler

/** `Bun.serve({ routes })` compatible route map. */
export type BunRoutes = Record<string, BunRouteValue>

/** Built, immutable HTTP application returned by `app()`. */
export interface HyperApp {
  readonly fetch: (req: Request, server?: unknown) => Response | Promise<Response>
  readonly routes: BunRoutes
  readonly websocket?: WebSocketHandler<WsSocketData>
  readonly routeList: readonly Route[]
  /** Mounted Bun `HTMLBundle` pages in registration order. */
  readonly pageList: readonly PageEntry[]
  /** Original config used by `sub-app` mounting, `testApp()`, and server adapters. */
  readonly config: AppConfig
  /** Boot env and plugins eagerly; rejects with the original error on failure. */
  readonly ready: () => Promise<void>
  /** Release static context resources and invoke plugin `dispose()` hooks in reverse order. */
  readonly dispose: () => Promise<void>
  readonly [Symbol.asyncDispose]: () => Promise<void>
}

/** Any built `HyperApp` or builder implementing `build(): HyperApp` (such as `Hyper`). */
export type AppLike = HyperApp | { build(): HyperApp }

/** Resolves either a `HyperApp` or a `HyperBuilderLike` to its built `HyperApp`. */
export function resolveApp(target: AppLike): HyperApp {
  return "build" in target ? target.build() : target
}

/**
 * Single boundary converting an internal context record to the user-augmentable `AppContext`.
 * Needed because downstream projects may augment `AppContext` with required properties.
 */
export function toAppContext(record: object): AppContext {
  return record as unknown as AppContext
}

/** Request arguments passed to component callbacks that inspect caller identity or state. */
export interface RequestArgs {
  readonly req: Request
  // Fields other components add to `ctx` aren't known statically here.
  readonly ctx: AppContext & Record<string, any>
}
