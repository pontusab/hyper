/**
 * Cloudflare Workers adapter (`@hyper/core/cloudflare`).
 *
 * - `cloudflare.serve(app)` binds per-request `env` / `executionCtx`, `defer()`, and `clientIp()`.
 * - `new Hyper().env(schema)` validates Worker `env` and types `ctx.env`.
 * - Optional `cloudflare<Bindings>()` types extra bindings on `ctx.env`.
 */

import {
  HYPER_PLUGIN_EXTEND,
  type Hyper,
  type HyperContextExtension,
  type RouteMap,
} from "../routing/hyper.ts"
import { getRequestContextExtras, setRequestContextExtras } from "../runtime/request-extras.ts"
import { HyperError } from "../security/error.ts"
import { type AppContext, type AppLike, resolveApp } from "../types.ts"

/** Minimal structural match for Cloudflare Workers' `ExecutionContext` (no `@cloudflare/workers-types` required). */
export interface CloudflareExecutionContext {
  waitUntil(promise: Promise<unknown>): void
  passThroughOnException?(): void
}

/** Per-request Cloudflare `(env, ctx)` pair returned by `cloudflare.getContext(req)`. */
export interface CloudflareContext<Env = Record<string, unknown>> {
  readonly env: Env
  readonly ctx: CloudflareExecutionContext
}

/** Standard Cloudflare Workers module export returned by `cloudflare.serve(app)`. */
export interface CloudflareWorkerHandler<Env = Record<string, unknown>> {
  fetch(request: Request, env: Env, ctx?: CloudflareExecutionContext): Response | Promise<Response>
}

export interface CloudflareServeOptions {
  /**
   * Trust Cloudflare's edge-overwritten `CF-Connecting-IP` header for `clientIp()`.
   * Enabled by default ONLY inside `cloudflare.serve()`. Set `false` if forwarding
   * through a non-Cloudflare proxy.
   */
  readonly trustCfConnectingIp?: boolean
}

const NOOP_EXECUTION_CTX: CloudflareExecutionContext = {
  waitUntil() {},
}

const CF_CONNECTING_IP = "cf-connecting-ip"

/** Read the active request's Cloudflare `(env, ctx)` pair, throwing outside `cloudflare.serve()`. */
export function getCloudflareContext<Env = Record<string, unknown>>(
  req: Request,
): CloudflareContext<Env> {
  const extras = getRequestContextExtras(req)
  if (extras?.executionCtx === undefined) {
    throw new HyperError({
      status: 500,
      message: "Cloudflare bindings are unavailable for this request.",
      why: "`ctx.env` / `ctx.executionCtx` was accessed outside `cloudflare.serve(app)`.",
      fix: "Export `cloudflare.serve(app)` as your Worker default export (or call `worker.fetch(req, env, ctx)` in tests).",
    })
  }
  return {
    env: extras.env as Env,
    ctx: extras.executionCtx as CloudflareExecutionContext,
  }
}

function makeBindingsExtension<Env>(): HyperContextExtension<{
  readonly env: Env
  readonly executionCtx: CloudflareExecutionContext
}> {
  const ext = <C extends AppContext, R extends RouteMap = {}, P extends string = string>(
    app: Hyper<C, R, P>,
  ): Hyper<C & { readonly env: Env; readonly executionCtx: CloudflareExecutionContext }, R, P> =>
    app as Hyper<C & { readonly env: Env; readonly executionCtx: CloudflareExecutionContext }, R, P>
  return Object.assign(ext, { [HYPER_PLUGIN_EXTEND]: true as const })
}

type InferHyperEnv<T> =
  T extends Hyper<infer Ctx, infer _Routes, infer _Prefix, infer _Errs, infer _Mw>
    ? Ctx extends { readonly env: infer Env }
      ? Env
      : Record<string, unknown>
    : Record<string, unknown>

/** Wrap a `Hyper` or `HyperApp` as a Cloudflare Workers `{ fetch(req, env, ctx) }` export. */
function serve<T extends AppLike, Env = InferHyperEnv<T>>(
  target: T,
  opts: CloudflareServeOptions = {},
): CloudflareWorkerHandler<Env> {
  const fetchFn = resolveApp(target).fetch
  const trustedIpHeader = opts.trustCfConnectingIp === false ? undefined : CF_CONNECTING_IP

  return {
    fetch(request: Request, env: Env, executionCtx?: CloudflareExecutionContext) {
      setRequestContextExtras(request, {
        env,
        executionCtx: executionCtx ?? NOOP_EXECUTION_CTX,
        trustedIpHeader,
      })
      return fetchFn(request)
    },
  }
}

export interface CloudflareAdapter {
  /** Type Worker bindings (`D1`, `KV`, `R2`, `Queues`, vars) as `ctx.env` + `ctx.executionCtx`. */
  <Env = Record<string, unknown>>(): HyperContextExtension<{
    readonly env: Env
    readonly executionCtx: CloudflareExecutionContext
  }>
  /** Wrap a `Hyper` or `HyperApp` as a Cloudflare Workers `{ fetch(req, env, ctx) }` export. */
  readonly serve: <T extends AppLike, Env = InferHyperEnv<T>>(
    target: T,
    opts?: CloudflareServeOptions,
  ) => CloudflareWorkerHandler<Env>
  /** Read the active request's `(env, ctx)` pair inside `cloudflare.serve()`. */
  readonly getContext: <Env = Record<string, unknown>>(req: Request) => CloudflareContext<Env>
}

export const cloudflare: CloudflareAdapter = /* @__PURE__ */ Object.assign(
  function cloudflare<Env = Record<string, unknown>>() {
    return makeBindingsExtension<Env>()
  },
  {
    serve,
    getContext: getCloudflareContext,
  },
) as CloudflareAdapter
