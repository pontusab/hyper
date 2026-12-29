/** Sync-first Effect execution engine for Hyper with abort-driven fiber interruption. */

import type { HandlerReturn, InternalHandlerCtx } from "@hyper/core"
import { Cause, Context, Effect, Exit, Layer, ManagedRuntime } from "effect"
import { type ErrorMappingOptions, causeToOutcome } from "./errors.ts"
import { HyperContext, HyperHandlerContext, HyperRequest } from "./services.ts"

/** Active Effect runtime + execution options bound to `ictx` across plain Hyper middleware chains. */
export interface ActiveEffectEnv {
  readonly holder: EffectRuntimeHolder<any>
  readonly opts: RunEffectOptions
}

/** Internal metadata attached to Effect route handlers for single-fiber composition and scoped opts. */
export interface EffectRouteMeta {
  readonly rawHandler: (ictx: InternalHandlerCtx) => unknown
  readonly scopedOpts?: Partial<RunEffectOptions> | undefined
  readonly ownHolder?: EffectRuntimeHolder<any> | undefined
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

let activeEffectEnvs: WeakMap<InternalHandlerCtx, ActiveEffectEnv> | undefined
let activeFiberContexts: WeakMap<InternalHandlerCtx, Context.Context<unknown>> | undefined
let effectRouteMetas: WeakMap<object, EffectRouteMeta> | undefined
let emptyRuntimeHolder: EffectRuntimeHolder<never> | undefined

/** Associate the active `{ holder, opts }` with a request's `InternalHandlerCtx`. */
export function setActiveEffectEnv(ictx: InternalHandlerCtx, env: ActiveEffectEnv): void {
  ;(activeEffectEnvs ??= new WeakMap()).set(ictx, env)
}

/** Read the active `{ holder, opts }` bound to a request's `InternalHandlerCtx`, if any. */
export function getActiveEffectEnv(ictx: InternalHandlerCtx): ActiveEffectEnv | undefined {
  return activeEffectEnvs?.get(ictx)
}

/** Bind an in-flight fiber `Context` across a plain middleware boundary for `ictx`. */
export function setActiveFiberContext(
  ictx: InternalHandlerCtx,
  ctx: Context.Context<unknown>,
): void {
  ;(activeFiberContexts ??= new WeakMap()).set(ictx, ctx)
}

/** Read the active fiber `Context` propagated across a plain middleware boundary, if any. */
export function getActiveFiberContext(
  ictx: InternalHandlerCtx,
): Context.Context<unknown> | undefined {
  return activeFiberContexts?.get(ictx)
}

/** Restore (or delete) the active fiber `Context` for `ictx` after leaving a plain middleware boundary. */
export function restoreActiveFiberContext(
  ictx: InternalHandlerCtx,
  prev: Context.Context<unknown> | undefined,
): void {
  if (activeFiberContexts === undefined) return
  if (prev === undefined) activeFiberContexts.delete(ictx)
  else activeFiberContexts.set(ictx, prev)
}

/** Attach unwrapped handler metadata without mutating properties on the handler function. */
export function setEffectRouteMeta(handler: object, meta: EffectRouteMeta): void {
  ;(effectRouteMetas ??= new WeakMap()).set(handler, meta)
}

/** Look up unwrapped handler metadata attached to a route handler, if any. */
export function getEffectRouteMeta(handler: object): EffectRouteMeta | undefined {
  return effectRouteMetas?.get(handler)
}

/** Shared lazily-allocated empty `EffectRuntimeHolder` for routes/middleware without an own Layer. */
export function getEmptyRuntimeHolder(): EffectRuntimeHolder<never> {
  return (emptyRuntimeHolder ??= new EffectRuntimeHolder<never>())
}

/** Merge route- or sub-app-scoped `RunEffectOptions` on top of parent options without mutating either. */
export function mergeRunOpts(
  base: RunEffectOptions,
  override?: Partial<RunEffectOptions>,
): RunEffectOptions {
  if (override === undefined) return base
  return {
    get errors() {
      const b = base.errors
      const o = override.errors
      if (b === undefined) return o
      if (o === undefined) return b
      return { ...b, ...o }
    },
    get onError() {
      const b = base.onError
      const o = override.onError
      if (o !== undefined && b !== undefined) {
        return (error: unknown, ctx: InternalHandlerCtx) => o(error, ctx) ?? b(error, ctx)
      }
      return o ?? b
    },
    get onDefect() {
      const b = base.onDefect
      const o = override.onDefect
      if (o !== undefined && b !== undefined) {
        return (defect: unknown, ctx: InternalHandlerCtx) => o(defect, ctx) ?? b(defect, ctx)
      }
      return o ?? b
    },
    provideRequestContext: override.provideRequestContext ?? base.provideRequestContext,
    interruptOnAbort: override.interruptOnAbort ?? base.interruptOnAbort,
    trace: override.trace ?? base.trace,
    scoped: override.scoped ?? base.scoped,
    routePath: override.routePath ?? base.routePath,
  }
}

/**
 * Shared runtime holder supporting incremental `.provide()` / `.provideService()`
 * before boot, cached synchronous `Context` access, isolated `.clone()`, and clean `dispose()`.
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

  setLayer<RNext>(layer: Layer.Layer<RNext, unknown, never>): EffectRuntimeHolder<RNext> {
    const prevOwned = this.#ownedRuntime
    this.#externalRuntime = undefined
    this.#ownedRuntime = undefined
    this.#syncContext = undefined
    this.#layer = layer as unknown as Layer.Layer<R, unknown, never>
    if (prevOwned !== undefined) {
      void prevOwned.dispose().catch((err) => {
        console.error("hyper: effect runtime dispose failed", err)
      })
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

  clone(): EffectRuntimeHolder<R> {
    if (this.#externalRuntime !== undefined) {
      return new EffectRuntimeHolder<R>({ runtime: this.#externalRuntime })
    }
    if (this.#layer !== undefined) {
      return new EffectRuntimeHolder<R>({ layer: this.#layer })
    }
    return new EffectRuntimeHolder<R>({
      ...(this.#syncContext !== undefined && { context: this.#syncContext }),
    })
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

  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose()
  }
}

let requestServiceKeys:
  | readonly [typeof HyperRequest.key, typeof HyperContext.key, typeof HyperHandlerContext.key]
  | undefined

function enrichRequestContext<R>(
  base: Context.Context<R>,
  ictx: InternalHandlerCtx,
): Context.Context<R> {
  const keys = (requestServiceKeys ??= [
    HyperRequest.key,
    HyperContext.key,
    HyperHandlerContext.key,
  ])
  const c1 = Context.addUnsafe(base, keys[0], ictx.req)
  const c2 = Context.addUnsafe(c1, keys[1], ictx.ctx)
  return Context.addUnsafe(c2, keys[2], ictx) as unknown as Context.Context<R>
}

function clearSideEffects(ictx: InternalHandlerCtx): void {
  const maybe = ictx as { clearResponseSideEffects?: () => void }
  maybe.clearResponseSideEffects?.()
}

function settleCauseSync(
  cause: Cause.Cause<unknown>,
  ictx: InternalHandlerCtx,
  options: RunEffectOptions,
): Response {
  const outcome = causeToOutcome(cause, ictx, options)
  if (outcome.kind === "error") throw outcome.error
  clearSideEffects(ictx)
  return outcome.response
}

/** Run an Effect with an already-materialized `Context<R>`, staying synchronous when possible. */
export function runEffectWithContext<R>(
  eff: Effect.Effect<HandlerReturn, unknown, unknown>,
  baseCtx: Context.Context<R>,
  ictx: InternalHandlerCtx,
  options: RunEffectOptions,
): HandlerReturn | Promise<HandlerReturn> {
  const signal = options.interruptOnAbort !== false ? ictx.req.signal : undefined
  if (signal?.aborted) {
    return settleCauseSync(Cause.interrupt(), ictx, options)
  }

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
              "url.path": ictx.url.pathname,
              "url.scheme": ictx.url.protocol.replace(/:$/, ""),
            },
          },
        )
      : scopedEff

  const fiber = Effect.runForkWith(runCtx as Context.Context<unknown>)(program)
  const syncExit = fiber.pollUnsafe()
  if (syncExit !== undefined) {
    return Exit.isSuccess(syncExit)
      ? syncExit.value
      : settleCauseSync(syncExit.cause, ictx, options)
  }

  return new Promise<HandlerReturn>((resolve, reject) => {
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
        return
      }
      try {
        const outcome = causeToOutcome(exit.cause, ictx, options)
        if (outcome.kind === "error") {
          reject(outcome.error)
          return
        }
        clearSideEffects(ictx)
        resolve(outcome.response)
      } catch (err) {
        reject(err)
      }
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
  if (options.interruptOnAbort !== false && ictx.req.signal?.aborted) {
    return settleCauseSync(Cause.interrupt(), ictx, options)
  }
  const cached = holder.getCachedContext()
  if (cached !== undefined) {
    return runEffectWithContext(eff, cached, ictx, options)
  }
  return holder.getContext().then((ctx) => runEffectWithContext(eff, ctx, ictx, options))
}

/** Execute an `Effect` merging an own sub-app/route holder on top of an inherited parent Context. */
export function runEffectWithMergedHolder<R>(
  eff: Effect.Effect<HandlerReturn, unknown, unknown>,
  ownHolder: EffectRuntimeHolder<R>,
  parentCtx: Context.Context<unknown> | undefined,
  parentHolder: EffectRuntimeHolder<any> | undefined,
  ictx: InternalHandlerCtx,
  options: RunEffectOptions,
): HandlerReturn | Promise<HandlerReturn> {
  if (options.interruptOnAbort !== false && ictx.req.signal?.aborted) {
    return settleCauseSync(Cause.interrupt(), ictx, options)
  }
  if (parentCtx !== undefined) {
    const ownCached = ownHolder.getCachedContext()
    if (ownCached !== undefined) {
      return runEffectWithContext(eff, Context.merge(parentCtx, ownCached), ictx, options)
    }
    return ownHolder
      .getContext()
      .then((ownCtx) => runEffectWithContext(eff, Context.merge(parentCtx, ownCtx), ictx, options))
  }
  if (parentHolder === undefined || parentHolder === ownHolder) {
    return runEffectFast(eff, ownHolder, ictx, options)
  }
  const parentCached = parentHolder.getCachedContext()
  const ownCached = ownHolder.getCachedContext()
  if (parentCached !== undefined && ownCached !== undefined) {
    return runEffectWithContext(eff, Context.merge(parentCached, ownCached), ictx, options)
  }
  return Promise.all([parentHolder.getContext(), ownHolder.getContext()]).then(([pCtx, oCtx]) =>
    runEffectWithContext(eff, Context.merge(pCtx, oCtx), ictx, options),
  )
}
