/** Sync-first Effect execution engine for Hyper with abort-driven fiber interruption. */

import type { HandlerReturn, InternalHandlerCtx } from "@hyper/core"
import { Context, Effect, Exit, Layer, ManagedRuntime } from "effect"
import { type ErrorMappingOptions, causeToResponse } from "./errors.ts"
import { HyperContext, HyperHandlerContext, HyperRequest } from "./services.ts"

/** Internal symbol carrying the active `{ holder, opts }` across plain Hyper middleware chains. */
export const ACTIVE_EFFECT_ENV: unique symbol = Symbol.for(
  "@hyper/effect/ActiveEnv",
) as unknown as typeof ACTIVE_EFFECT_ENV

/** Active Effect runtime + execution options attached to `ictx` when wrapped by plain middleware. */
export interface ActiveEffectEnv {
  readonly holder: EffectRuntimeHolder<any>
  readonly opts: RunEffectOptions
}

/** Execution options for running an Effect handler. */
export interface RunEffectOptions extends ErrorMappingOptions {
  /** Provide `HyperRequest`, `HyperContext`, `HyperHandlerContext` per request. Default: `true`. */
  readonly provideRequestContext?: boolean | undefined
  /** Interrupt the Effect fiber if `req.signal` aborts. Default: `true`. */
  readonly interruptOnAbort?: boolean | undefined
  /** Wrap each request fiber in `Effect.withSpan("METHOD /path")`. Default: `false`. */
  readonly trace?: boolean | undefined
  /** Wrap each request fiber in `Effect.scoped(...)` for per-request `acquireRelease`. Default: `false`. */
  readonly scoped?: boolean | undefined
  /** Route path template (used for tracing span name). */
  readonly routePath?: string | undefined
}

/**
 * Shared runtime holder supporting incremental `.provide()` / `.provideService()`
 * before boot, cached synchronous `Context` access, and clean `dispose()`.
 */
export class EffectRuntimeHolder<R = never> {
  #externalRuntime: ManagedRuntime.ManagedRuntime<R, unknown> | undefined
  #layer: Layer.Layer<R, unknown, never> | undefined
  #ownedRuntime: ManagedRuntime.ManagedRuntime<R, unknown> | undefined
  #syncContext: Context.Context<R> | undefined

  constructor(opts?: {
    readonly runtime?: ManagedRuntime.ManagedRuntime<R, unknown> | undefined
    readonly layer?: Layer.Layer<R, unknown, never> | undefined
    readonly context?: Context.Context<R> | undefined
  }) {
    this.#externalRuntime = opts?.runtime
    this.#layer = opts?.layer
    if (opts?.context !== undefined) {
      this.#syncContext = opts.context
    } else if (opts?.runtime === undefined && opts?.layer === undefined) {
      this.#syncContext = Context.empty() as unknown as Context.Context<R>
    }
  }

  get hasLayerOrRuntime(): boolean {
    return this.#externalRuntime !== undefined || this.#layer !== undefined
  }

  setLayer<RNext>(layer: Layer.Layer<RNext, unknown, never>): EffectRuntimeHolder<RNext> {
    const prevOwned = this.#ownedRuntime
    this.#externalRuntime = undefined
    this.#ownedRuntime = undefined
    this.#syncContext = undefined
    this.#layer = layer as unknown as Layer.Layer<R, unknown, never>
    if (prevOwned !== undefined) {
      void prevOwned.dispose()
    }
    return this as unknown as EffectRuntimeHolder<RNext>
  }

  getLayer(): Layer.Layer<R, unknown, never> {
    if (this.#externalRuntime !== undefined) {
      const ext = this.#externalRuntime
      return Layer.effectContext(ext.contextEffect) as Layer.Layer<R, unknown, never>
    }
    return (this.#layer ?? Layer.empty) as Layer.Layer<R, unknown, never>
  }

  cloneWithLayer<RNext>(layer: Layer.Layer<RNext, unknown, never>): EffectRuntimeHolder<RNext> {
    return new EffectRuntimeHolder<RNext>({ layer })
  }

  getCachedContext(): Context.Context<R> | undefined {
    if (this.#syncContext !== undefined) return this.#syncContext
    if (this.#externalRuntime !== undefined) return this.#externalRuntime.cachedContext
    if (this.#ownedRuntime !== undefined) return this.#ownedRuntime.cachedContext
    return undefined
  }

  async getContext(): Promise<Context.Context<R>> {
    const cached = this.getCachedContext()
    if (cached !== undefined) return cached
    if (this.#externalRuntime !== undefined) {
      return await this.#externalRuntime.context()
    }
    if (this.#ownedRuntime === undefined) {
      this.#ownedRuntime = ManagedRuntime.make(this.getLayer())
    }
    return await this.#ownedRuntime.context()
  }

  async dispose(): Promise<void> {
    const owned = this.#ownedRuntime
    this.#ownedRuntime = undefined
    if (owned !== undefined) {
      await owned.dispose()
    }
  }
}

const HYPER_REQ_KEY = HyperRequest.key
const HYPER_CTX_KEY = HyperContext.key
const HYPER_HCTX_KEY = HyperHandlerContext.key

function enrichRequestContext<R>(
  base: Context.Context<R>,
  ictx: InternalHandlerCtx,
): Context.Context<R> {
  const c1 = Context.addUnsafe(base, HYPER_REQ_KEY, ictx.req)
  const c2 = Context.addUnsafe(c1, HYPER_CTX_KEY, ictx.ctx)
  return Context.addUnsafe(c2, HYPER_HCTX_KEY, ictx) as unknown as Context.Context<R>
}

/** Run an Effect with an already-materialized `Context<R>`, staying synchronous when possible. */
export function runEffectWithContext<R>(
  eff: Effect.Effect<HandlerReturn, unknown, unknown>,
  baseCtx: Context.Context<R>,
  ictx: InternalHandlerCtx,
  options: RunEffectOptions,
): HandlerReturn | Promise<HandlerReturn> {
  const runCtx =
    options.provideRequestContext !== false ? enrichRequestContext(baseCtx, ictx) : baseCtx

  const scopedEff =
    options.scoped === true
      ? (Effect.scoped(eff as Effect.Effect<HandlerReturn, unknown, never>) as Effect.Effect<
          HandlerReturn,
          unknown,
          unknown
        >)
      : eff

  const program =
    options.trace === true
      ? Effect.withSpan(
          Effect.tap(scopedEff, (out) =>
            out instanceof Response
              ? Effect.annotateCurrentSpan("http.response.status_code", out.status)
              : Effect.void,
          ),
          `${ictx.req.method} ${options.routePath ?? ictx.url.pathname}`,
          {
            attributes: {
              "http.request.method": ictx.req.method,
              ...(options.routePath !== undefined && { "http.route": options.routePath }),
              "url.full": ictx.req.url,
            },
          },
        )
      : scopedEff

  const fiber = Effect.runForkWith(runCtx as Context.Context<unknown>)(program)
  const syncExit = fiber.pollUnsafe()
  if (syncExit !== undefined) {
    return Exit.isSuccess(syncExit)
      ? syncExit.value
      : causeToResponse(syncExit.cause, ictx, options)
  }

  return new Promise<HandlerReturn>((resolve) => {
    const signal = options.interruptOnAbort !== false ? ictx.req.signal : undefined
    let onAbort: (() => void) | undefined

    if (signal !== undefined) {
      if (signal.aborted) {
        fiber.interruptUnsafe()
      } else {
        onAbort = () => {
          fiber.interruptUnsafe()
        }
        signal.addEventListener("abort", onAbort, { once: true })
      }
    }

    fiber.addObserver((exit) => {
      if (signal !== undefined && onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort)
      }
      resolve(Exit.isSuccess(exit) ? exit.value : causeToResponse(exit.cause, ictx, options))
    })
  })
}

/** Execute an `Effect` against an `EffectRuntimeHolder`, staying synchronous when warm. */
export function runEffectFast<R>(
  eff: Effect.Effect<HandlerReturn, unknown, unknown>,
  holder: EffectRuntimeHolder<R>,
  ictx: InternalHandlerCtx,
  options: RunEffectOptions,
): HandlerReturn | Promise<HandlerReturn> {
  const cached = holder.getCachedContext()
  if (cached !== undefined) {
    return runEffectWithContext(eff, cached, ictx, options)
  }
  return holder.getContext().then((ctx) => runEffectWithContext(eff, ctx, ictx, options))
}
