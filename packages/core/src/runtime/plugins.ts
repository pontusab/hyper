/**
 * Plugin lifecycle contract, hook compilation, boot/teardown orchestration,
 * and `onResponse` execution shared across `app()` and `bun-routes.ts`.
 */

import type { EnvConfigLike } from "../schema/env.ts"
import { isThenable } from "../schema/standard.ts"
import { type AppContext, type HyperApp, type Route, toAppContext } from "../types.ts"

export interface EnvBootResult {
  readonly env: Record<string, unknown>
  readonly wrapScope?: <T>(fn: () => T) => T
  /** Bind per-request Worker/runtime env onto `ctx.env` before the handler runs. */
  readonly wrapRequest?: (
    req: Request,
    next: () => Response | Promise<Response>,
  ) => Response | Promise<Response>
}

export type PluginDeriveFn = (args: {
  readonly ctx: AppContext
  readonly env: unknown
  readonly req: Request
}) => object | Promise<object>

/** Plugin contract for extending `app()` with boot, context, route, and request hooks. */
export interface HyperPlugin {
  readonly name: string
  /** Set when `request.onError` logs unhandled errors itself so core skips stderr logging. */
  readonly reportsErrors?: boolean
  /** Mounting scope checked by `sub-app` mounting (`"root"` throws on sub-apps; `"scoped"` propagates). */
  readonly scope?: "root" | "scoped"
  /** Env config metadata retained by `defineEnv()` so `testApp()` can override env sources. */
  readonly envConfig?: EnvConfigLike
  /** Optional boot-time env loader (used by `defineEnv()`). */
  readonly loadEnv?: (req?: Request) => EnvBootResult | Promise<EnvBootResult>
  /** Optional per-request context derivation run before `request.before`. */
  readonly derive?: PluginDeriveFn
  /** Build-time route transform run once before `Bun.serve` handler compilation. */
  readonly transformRoute?: (route: Route) => Route
  readonly context?: (env: unknown) => object | Promise<object>
  readonly build?: (app: HyperApp) => void | Promise<void>
  readonly dispose?: () => void | Promise<void>
  readonly request?: {
    readonly preRoute?: (args: {
      readonly req: Request
    }) => Response | undefined | Promise<Response | undefined>
    readonly onNotFound?: (args: {
      readonly req: Request
    }) => Response | undefined | Promise<Response | undefined>
    readonly before?: (args: {
      readonly req: Request
      readonly ctx: AppContext
      readonly route?: Route
      readonly params?: Readonly<Record<string, string>>
    }) => void | Response | undefined | Promise<void | Response | undefined>
    readonly after?: (args: {
      readonly req: Request
      readonly ctx: AppContext
      readonly res: Response
      readonly route?: Route
    }) => void | Promise<void>
    readonly onError?: (args: {
      readonly req: Request
      readonly ctx: AppContext
      readonly error: unknown
      readonly route?: Route
    }) => void | Promise<void>
    readonly onResponse?: (args: {
      readonly req: Request
      readonly res: Response
    }) => void | Promise<void>
  }
}

type ReqHooks = NonNullable<HyperPlugin["request"]>

export interface CompiledHooks {
  readonly derive: readonly PluginDeriveFn[]
  readonly preRoute: readonly NonNullable<ReqHooks["preRoute"]>[]
  readonly before: readonly NonNullable<ReqHooks["before"]>[]
  readonly after: readonly NonNullable<ReqHooks["after"]>[]
  readonly onNotFound: readonly NonNullable<ReqHooks["onNotFound"]>[]
  readonly onError: readonly NonNullable<ReqHooks["onError"]>[]
  readonly onResponse: readonly NonNullable<ReqHooks["onResponse"]>[]
  readonly hasLifecycle: boolean
  readonly reportsErrors: boolean
}

function makeCompiledHooks(
  derive: readonly PluginDeriveFn[],
  preRoute: readonly NonNullable<ReqHooks["preRoute"]>[],
  before: readonly NonNullable<ReqHooks["before"]>[],
  after: readonly NonNullable<ReqHooks["after"]>[],
  onNotFound: readonly NonNullable<ReqHooks["onNotFound"]>[],
  onError: readonly NonNullable<ReqHooks["onError"]>[],
  onResponse: readonly NonNullable<ReqHooks["onResponse"]>[],
  reportsErrors: boolean,
): CompiledHooks {
  return {
    derive,
    preRoute,
    before,
    after,
    onNotFound,
    onError,
    onResponse,
    hasLifecycle: before.length + after.length + onError.length > 0,
    reportsErrors,
  }
}

export interface BootedState {
  readonly env: Record<string, unknown>
  readonly staticCtx: AppContext
  readonly hasStaticCtx: boolean
  readonly wrapScope?: <T>(fn: () => T) => T
  readonly wrapRequest?: (
    req: Request,
    next: () => Response | Promise<Response>,
  ) => Response | Promise<Response>
  readonly disposeContext?: () => Promise<void>
}

const EMPTY_ARR: readonly never[] = /* @__PURE__ */ Object.freeze([])
const EMPTY_OBJ: Record<string, unknown> = /* @__PURE__ */ Object.freeze({})
export const EMPTY_APP_CTX: AppContext = /* @__PURE__ */ toAppContext(EMPTY_OBJ)

export async function noopAsync(): Promise<void> {}

export const EMPTY_HOOKS: CompiledHooks = /* @__PURE__ */ makeCompiledHooks(
  EMPTY_ARR,
  EMPTY_ARR,
  EMPTY_ARR,
  EMPTY_ARR,
  EMPTY_ARR,
  EMPTY_ARR,
  EMPTY_ARR,
  false,
)

export const WARM_EMPTY_BOOT: BootedState = {
  env: EMPTY_OBJ,
  staticCtx: EMPTY_APP_CTX,
  hasStaticCtx: false,
}

export function compileHooks(plugins: readonly HyperPlugin[]): CompiledHooks {
  if (plugins.length === 0) return EMPTY_HOOKS
  const derive: PluginDeriveFn[] = []
  const preRoute: NonNullable<ReqHooks["preRoute"]>[] = []
  const before: NonNullable<ReqHooks["before"]>[] = []
  const after: NonNullable<ReqHooks["after"]>[] = []
  const onNotFound: NonNullable<ReqHooks["onNotFound"]>[] = []
  const onError: NonNullable<ReqHooks["onError"]>[] = []
  const onResponse: NonNullable<ReqHooks["onResponse"]>[] = []
  let reportsErrors = false
  for (const p of plugins) {
    if (p.reportsErrors) reportsErrors = true
    if (p.derive) derive.push(p.derive)
    const r = p.request
    if (!r) continue
    if (r.preRoute) preRoute.push(r.preRoute)
    if (r.before) before.push(r.before)
    if (r.after) after.push(r.after)
    if (r.onNotFound) onNotFound.push(r.onNotFound)
    if (r.onError) onError.push(r.onError)
    if (r.onResponse) onResponse.push(r.onResponse)
  }
  return makeCompiledHooks(
    derive,
    preRoute,
    before,
    after,
    onNotFound,
    onError,
    onResponse,
    reportsErrors,
  )
}

/** True when a plugin has no boot-time hooks (`loadEnv`, `context`, or `build`). */
export function isBootlessPlugin(p: HyperPlugin): boolean {
  return !p.loadEnv && !p.context && !p.build
}

export async function disposePlugins(
  plugins: readonly HyperPlugin[],
  count: number = plugins.length,
  skipBootless = false,
): Promise<void> {
  for (let i = count - 1; i >= 0; i--) {
    const p = plugins[i]
    if (!p || (skipBootless && isBootlessPlugin(p))) continue
    try {
      await p.dispose?.()
    } catch (err) {
      console.error("hyper: plugin dispose failed:", err)
    }
  }
}

export function collectContextDisposers(
  added: object,
  out: Array<() => PromiseLike<void> | void>,
): void {
  for (const v of Object.values(added)) {
    if (v === null || typeof v !== "object") continue
    const rec = v as Record<PropertyKey, unknown>
    if (typeof rec[Symbol.asyncDispose] === "function") {
      const fn = rec[Symbol.asyncDispose] as () => PromiseLike<void>
      out.push(() => fn.call(v))
    } else if (typeof rec[Symbol.dispose] === "function") {
      const fn = rec[Symbol.dispose] as () => void
      out.push(() => fn.call(v))
    }
  }
}

export async function runDisposers(
  disposers: readonly (() => PromiseLike<void> | void)[],
): Promise<void> {
  for (let i = disposers.length - 1; i >= 0; i--) {
    try {
      await disposers[i]!()
    } catch (err) {
      console.error("hyper: disposer failed:", err)
    }
  }
}

/** Sync-first plugin boot; returns a `Promise` only when a hook is asynchronous. */
export function bootPlugins(
  plugins: readonly HyperPlugin[],
  instance: HyperApp,
  req?: Request,
): BootedState | Promise<BootedState> {
  let env: Record<string, unknown> = EMPTY_OBJ
  let wrapScope: (<T>(fn: () => T) => T) | undefined
  let wrapRequest:
    | ((req: Request, next: () => Response | Promise<Response>) => Response | Promise<Response>)
    | undefined
  const staticCtx: Record<string, unknown> = {}
  const disposers: Array<() => PromiseLike<void> | void> = []
  let built = 0

  const applyEnv = (loaded: EnvBootResult): void => {
    env = env === EMPTY_OBJ ? { ...loaded.env } : { ...env, ...loaded.env }
    if (loaded.wrapScope) {
      const next = loaded.wrapScope
      const prev = wrapScope
      wrapScope = prev ? (fn) => prev(() => next(fn)) : next
    }
    if (loaded.wrapRequest) {
      const next = loaded.wrapRequest
      const prev = wrapRequest
      wrapRequest = prev ? (r, fn) => prev(r, () => next(r, fn)) : next
    }
  }

  const applyCtx = (added: object): void => {
    if (added && typeof added === "object") {
      Object.assign(staticCtx, added)
      collectContextDisposers(added, disposers)
    }
  }

  const buildResult = (): BootedState => {
    const hasStaticCtx = Reflect.ownKeys(staticCtx).length > 0
    return {
      env,
      staticCtx: hasStaticCtx ? toAppContext(staticCtx) : EMPTY_APP_CTX,
      hasStaticCtx,
      ...(wrapScope !== undefined && { wrapScope }),
      ...(wrapRequest !== undefined && { wrapRequest }),
      ...(disposers.length > 0 && { disposeContext: () => runDisposers(disposers) }),
    }
  }

  let rolledBack = false
  const rollback = (err: unknown): Promise<never> | never => {
    if (rolledBack) throw err
    rolledBack = true
    if (built === 0 && disposers.length === 0) throw err
    // Only roll back plugins booted in this attempt; bootless plugins own external
    // resources created outside `bootPlugins()` and are cleaned up once by `app.dispose()`.
    return disposePlugins(plugins, built, true)
      .then(() => runDisposers(disposers))
      .then(() => {
        throw err
      })
  }

  const runPlugins = (start: number): BootedState | Promise<BootedState> => {
    try {
      for (let i = start; i < plugins.length; i++) {
        const p = plugins[i]!
        if (p.context) {
          const added = p.context(env)
          if (isThenable<object>(added)) {
            return (async () => {
              try {
                applyCtx(await added)
                if (p.build) await p.build(instance)
                built = i + 1
              } catch (e) {
                return rollback(e)
              }
              return runPlugins(i + 1)
            })()
          }
          applyCtx(added)
        }
        if (p.build) {
          const b = p.build(instance)
          if (isThenable<void>(b)) {
            return Promise.resolve(b).then(() => {
              built = i + 1
              return runPlugins(i + 1)
            }, rollback)
          }
        }
        built = i + 1
      }
    } catch (e) {
      return rollback(e)
    }
    return buildResult()
  }

  for (let i = 0; i < plugins.length; i++) {
    const p = plugins[i]!
    if (!p.loadEnv) continue
    const loaded = p.loadEnv(req)
    if (isThenable<EnvBootResult>(loaded)) {
      return (async () => {
        applyEnv(await loaded)
        for (let j = i + 1; j < plugins.length; j++) {
          if (plugins[j]!.loadEnv) applyEnv(await plugins[j]!.loadEnv!(req))
        }
        return runPlugins(0)
      })()
    }
    applyEnv(loaded)
  }
  return runPlugins(0)
}

/**
 * Sync-first sequential hook runner: allocates zero Promises on sync hooks,
 * switching to async only on the first thenable. When `swallowLabel` is set,
 * sync throws and rejections are logged instead of aborting subsequent hooks.
 */
export function runHookChain<A>(
  hooks: readonly ((arg: A) => void | Promise<void>)[],
  arg: A,
  swallowLabel?: string,
): void | Promise<void> {
  for (let i = 0; i < hooks.length; i++) {
    try {
      const r = hooks[i]!(arg)
      if (isThenable<void>(r)) {
        return (async () => {
          try {
            await r
          } catch (e) {
            if (swallowLabel === undefined) throw e
            console.error(swallowLabel, e)
          }
          for (let j = i + 1; j < hooks.length; j++) {
            try {
              await hooks[j]!(arg)
            } catch (e) {
              if (swallowLabel === undefined) throw e
              console.error(swallowLabel, e)
            }
          }
        })()
      }
    } catch (e) {
      if (swallowLabel === undefined) throw e
      console.error(swallowLabel, e)
    }
  }
}

/** Run `onResponse` hooks; hook errors are logged so the response is still delivered. */
export function applyOnResponse(
  hooks: CompiledHooks,
  req: Request,
  out: Response | Promise<Response>,
): Response | Promise<Response> {
  if (isThenable<Response>(out)) return out.then((res) => applyOnResponse(hooks, req, res))
  const p = runHookChain(hooks.onResponse, { req, res: out }, "hyper: onResponse hook failed")
  return p ? p.then(() => out) : out
}
