/**
 * First-class Cloudflare Workers adapter (`@hyper/core/cloudflare`).
 *
 * - Per-request isolated `env` & `ExecutionContext` via WeakMap (zero global mutation).
 * - Automatic `defer()` → `executionCtx.waitUntil(...)` forwarding.
 * - Strict `CF-Connecting-IP` → `clientIp()` binding scoped strictly to Workers requests.
 * - Cached Standard Schema validation for Cloudflare `env` bindings & secrets.
 */

import { setTrustedIpHeader } from "../http/client-ip.ts"
import {
  HYPER_PLUGIN_EXTEND,
  type Hyper,
  type HyperContextExtension,
  type RouteMap,
} from "../routing/hyper.ts"
import { setDeferredTracker } from "../runtime/context.ts"
import { markSecrets } from "../schema/env.ts"
import {
  type StandardSchemaV1,
  type StandardSchemaV1Result,
  isThenable,
  issuePath,
} from "../schema/standard.ts"
import { HyperError } from "../security/error.ts"
import { type AppContext, type AppLike, resolveApp } from "../types.ts"

/** Minimal structural match for Cloudflare Workers' `ExecutionContext` (no `@cloudflare/workers-types` required). */
export interface CloudflareExecutionContext {
  waitUntil(promise: Promise<unknown>): void
  passThroughOnException?(): void
}

/** Per-request Cloudflare bindings exposed as `ctx.cf` via `cloudflare.bindings<Env>()`. */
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

export interface CloudflareEnvOptions {
  /** Dot-paths treated as secrets and redacted from structured logs. */
  readonly secrets?: readonly string[]
}

const NOOP_EXECUTION_CTX: CloudflareExecutionContext = {
  waitUntil() {},
}

let requestBindings: WeakMap<Request, CloudflareContext<unknown>> | null = null

function bindCloudflareRequest(
  req: Request,
  env: unknown,
  ctx: CloudflareExecutionContext | undefined,
): void {
  ;(requestBindings ??= new WeakMap()).set(req, {
    env,
    ctx: ctx ?? NOOP_EXECUTION_CTX,
  })
}

/** Read the active request's Cloudflare `(env, ctx)` pair, throwing a clear error outside `cloudflare.serve()`. */
export function getCloudflareContext<Env = Record<string, unknown>>(
  req: Request,
): CloudflareContext<Env> {
  const entry = requestBindings?.get(req)
  if (entry === undefined) {
    throw new HyperError({
      status: 500,
      message: "Cloudflare bindings are unavailable for this request.",
      why: "`ctx.cf` was accessed outside `cloudflare.serve(app)`.",
      fix: "Export `cloudflare.serve(app)` as your Worker default export (or call `worker.fetch(req, env, ctx)` in tests).",
    })
  }
  return entry as CloudflareContext<Env>
}

/**
 * Typed extension attaching Cloudflare's per-request `env` (D1, KV, R2, DO, Queues, secrets)
 * and `ExecutionContext` onto `ctx.cf`.
 */
function bindings<Env = Record<string, unknown>>(): HyperContextExtension<{
  readonly cf: CloudflareContext<Env>
}> {
  const ext = <C extends AppContext, R extends RouteMap = {}, P extends string = string>(
    app: Hyper<C, R, P>,
  ): Hyper<C & { readonly cf: CloudflareContext<Env> }, R, P> =>
    app.derive(({ req }) => ({
      cf: getCloudflareContext<Env>(req),
    }))
  return Object.assign(ext, { [HYPER_PLUGIN_EXTEND]: true as const })
}

type InferSchemaOut<S extends StandardSchemaV1> =
  S extends StandardSchemaV1<unknown, infer Out> ? Out : unknown

function formatEnvValidationError(result: StandardSchemaV1Result<unknown>): HyperError {
  const details = (result.issues ?? [])
    .map((issue) => `${issuePath(issue).join(".") || "(root)"}: ${issue.message}`)
    .join("; ")
  return new HyperError({
    status: 500,
    message: "Worker environment validation failed.",
    why: details || "Cloudflare env did not match declared schema.",
    fix: "Verify your wrangler.toml vars, bindings, and `wrangler secret` values.",
  })
}

/**
 * Validate Cloudflare's per-request `env` object against a Standard Schema (Valibot, Zod, ArkType),
 * caching the parsed result per `env` reference via WeakMap (O(1) on warm isolate requests,
 * fresh validation across distinct test envs) and exposing it on `ctx.cfEnv`.
 */
function env<S extends StandardSchemaV1>(
  schema: S,
  opts?: CloudflareEnvOptions,
): HyperContextExtension<{ readonly cfEnv: InferSchemaOut<S> }> {
  const cache = new WeakMap<object, InferSchemaOut<S>>()

  const parse = (rawEnv: unknown): InferSchemaOut<S> | Promise<InferSchemaOut<S>> => {
    const key = rawEnv !== null && typeof rawEnv === "object" ? (rawEnv as object) : null
    if (key !== null) {
      const hit = cache.get(key)
      if (hit !== undefined) return hit
    }

    const finalize = (res: StandardSchemaV1Result<unknown>): InferSchemaOut<S> => {
      if (res.issues?.length) throw formatEnvValidationError(res)
      const value = ("value" in res ? res.value : undefined) as InferSchemaOut<S>
      if (opts?.secrets?.length && value !== null && typeof value === "object") {
        markSecrets(value as object, opts.secrets)
      }
      if (key !== null) cache.set(key, value)
      return value
    }

    const res = schema["~standard"].validate(rawEnv)
    return isThenable<StandardSchemaV1Result<unknown>>(res) ? res.then(finalize) : finalize(res)
  }

  const ext = <C extends AppContext, R extends RouteMap = {}, P extends string = string>(
    app: Hyper<C, R, P>,
  ): Hyper<C & { readonly cfEnv: InferSchemaOut<S> }, R, P> =>
    app.derive(({ req }) => {
      const cf = getCloudflareContext(req)
      const parsed = parse(cf.env)
      return isThenable<InferSchemaOut<S>>(parsed)
        ? parsed.then((cfEnv) => ({ cfEnv }))
        : { cfEnv: parsed }
    })
  return Object.assign(ext, { [HYPER_PLUGIN_EXTEND]: true as const })
}

/**
 * Wrap a `Hyper` instance or built `HyperApp` as a Cloudflare Workers module handler:
 * `export default cloudflare.serve(app)`.
 */
function serve<Env = Record<string, unknown>>(
  target: AppLike,
  opts: CloudflareServeOptions = {},
): CloudflareWorkerHandler<Env> {
  const resolved = resolveApp(target)
  const trustCfIp = opts.trustCfConnectingIp !== false
  const fetchFn = resolved.fetch

  return {
    fetch(request: Request, workerEnv: Env, executionCtx?: CloudflareExecutionContext) {
      bindCloudflareRequest(request, workerEnv, executionCtx)

      if (executionCtx !== undefined && typeof executionCtx.waitUntil === "function") {
        setDeferredTracker(request, executionCtx)
      }

      if (trustCfIp) setTrustedIpHeader(request, "cf-connecting-ip")

      return fetchFn(request)
    },
  }
}

export interface CloudflareAdapter {
  readonly bindings: <Env = Record<string, unknown>>() => HyperContextExtension<{
    readonly cf: CloudflareContext<Env>
  }>
  readonly env: <S extends StandardSchemaV1>(
    schema: S,
    opts?: CloudflareEnvOptions,
  ) => HyperContextExtension<{ readonly cfEnv: InferSchemaOut<S> }>
  readonly serve: <Env = Record<string, unknown>>(
    target: AppLike,
    opts?: CloudflareServeOptions,
  ) => CloudflareWorkerHandler<Env>
  readonly getContext: <Env = Record<string, unknown>>(req: Request) => CloudflareContext<Env>
}

export const cloudflare: CloudflareAdapter = {
  bindings,
  env,
  serve,
  getContext: getCloudflareContext,
}
