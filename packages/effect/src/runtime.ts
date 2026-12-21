/**
 * High-performance Effect execution engine for Hyper.
 *
 * Performance architecture:
 * - Zero-Promise synchronous fast path: executes `Effect.runForkWith(ctx)(eff)`
 *   and polls `fiber.pollUnsafe()` immediately. Pure / synchronous Effects
 *   complete on the call stack and return their `HandlerReturn` directly to
 *   Hyper's zero-Promise `Bun.serve` fast path!
 * - Single-Promise async path with native interruption: when `fiber.pollUnsafe()`
 *   is `undefined`, attaches a single `fiber.addObserver(...)` and wires
 *   `req.signal` abort → `fiber.interruptUnsafe()` so client disconnects
 *   immediately trigger Effect finalizers (`Effect.acquireRelease`, `ensuring`,
 *   `onInterrupt`).
 * - Lazy-cached `ManagedRuntime` context: once the app's `Layer` is built,
 *   subsequent requests read `cachedContext` in 1 property access with zero
 *   async hops.
 */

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
  // biome-ignore lint/suspicious/noExplicitAny: runtime-erased R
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
 * Mutable-until-booted runtime holder shared across an `EffectHyper` /
 * `effectPlugin` instance. Supports incremental `.provide(layer)` and
 * `.provideService(tag, impl)` chaining before first request, and clean
 * `dispose()` on shutdown.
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

  /** True when this holder manages a non-empty Layer or external ManagedRuntime. */
  get hasLayerOrRuntime(): boolean {
    return this.#externalRuntime !== undefined || this.#layer !== undefined
  }

  /** Replace the backing layer (used by `.provide()` / `.provideService()` before boot). */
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

  /** Return the current layer (lifts an external ManagedRuntime if one was supplied). */
  getLayer(): Layer.Layer<R, unknown, never> {
    if (this.#externalRuntime !== undefined) {
      const ext = this.#externalRuntime
      return Layer.effectContext(ext.contextEffect) as Layer.Layer<R, unknown, never>
    }
    return (this.#layer ?? Layer.empty) as Layer.Layer<R, unknown, never>
  }

  /** Clone this holder with a replacement layer (used by `.withLayer()` for testing). */
  cloneWithLayer<RNext>(layer: Layer.Layer<RNext, unknown, never>): EffectRuntimeHolder<RNext> {
    return new EffectRuntimeHolder<RNext>({ layer })
  }

  /** Return the cached `Context<R>` synchronously if already warm, else `undefined`. */
  getCachedContext(): Context.Context<R> | undefined {
    if (this.#syncContext !== undefined) return this.#syncContext
    if (this.#externalRuntime !== undefined) {
      const c = this.#externalRuntime.cachedContext
      if (c !== undefined) return c
      return undefined
    }
    if (this.#ownedRuntime !== undefined) {
      const c = this.#ownedRuntime.cachedContext
      if (c !== undefined) return c
    }
    return undefined
  }

  /** Materialize (and cache) the `Context<R>` asynchronously. */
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

  /** Dispose the owned `ManagedRuntime` (never disposes a caller-owned external runtime). */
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

/**
 * Attach request-scoped Effect services (`HyperRequest`, `HyperContext`,
 * `HyperHandlerContext`) to a base `Context<R>` using Effect v4's O(1)
 * persistent overlay (`Context.addUnsafe`), avoiding `Map` copies and
 * preserving Effect's internal `cacheRoot`.
 */
function enrichRequestContext<R>(
  base: Context.Context<R>,
  ictx: InternalHandlerCtx,
): Context.Context<R> {
  const c1 = Context.addUnsafe(base, HYPER_REQ_KEY, ictx.req)
  const c2 = Context.addUnsafe(c1, HYPER_CTX_KEY, ictx.ctx)
  return Context.addUnsafe(c2, HYPER_HCTX_KEY, ictx) as unknown as Context.Context<R>
}

/**
 * Run an Effect with an already-materialized `Context<R>`, using the
 * zero-Promise synchronous fast path whenever the fiber finishes without
 * suspending.
 */
export function runEffectWithContext<R>(
  eff: Effect.Effect<HandlerReturn, unknown, unknown>,
  baseCtx: Context.Context<R>,
  ictx: InternalHandlerCtx,
  options: RunEffectOptions,
): HandlerReturn | Promise<HandlerReturn> {
  const provideReq = options.provideRequestContext !== false
  const runCtx = provideReq ? enrichRequestContext(baseCtx, ictx) : baseCtx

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
    if (Exit.isSuccess(syncExit)) {
      return syncExit.value
    }
    return causeToResponse(syncExit.cause, ictx, options)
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
      if (Exit.isSuccess(exit)) {
        resolve(exit.value)
      } else {
        resolve(causeToResponse(exit.cause, ictx, options))
      }
    })
  })
}

/**
 * Execute an `Effect` against an `EffectRuntimeHolder`, staying synchronous
 * when the runtime context is warm and the Effect completes synchronously.
 */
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
