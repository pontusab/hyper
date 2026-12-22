/**
 * Context decoration — three-tier dependency injection.
 *
 * 1. `decorate(env => ({ db, redis }))` at app / group / route level
 *    — static singletons constructed once at boot. Disposed in reverse
 *    order on shutdown via `Symbol.asyncDispose`.
 * 2. `derive(fn)` — runs per-request; computes values from ctx/req
 *    (e.g., `ctx.user` from a JWT claim).
 * 3. Plugin-installed context via `plugin.context`.
 */

import { isThenable } from "./standard-schema.ts"
import type { AppContext } from "./types.ts"

export type DecorateFactory<Env = unknown, Added = unknown> = (env: Env) => Added | Promise<Added>

export type DeriveFactory<
  Env = unknown,
  CtxIn extends AppContext = AppContext,
  Added = unknown,
> = (args: { ctx: CtxIn; env: Env; req: Request }) => Added | Promise<Added>

/** Registry built at app() time; applied to each request's ctx. */
export interface ContextBlueprint<Env = unknown> {
  readonly decorators: readonly DecorateFactory<Env>[]
  readonly derives: readonly DeriveFactory<Env>[]
}

/**
 * Resolve all `decorate()` entries once at boot. Returns the merged
 * static context plus a disposer (async) that runs in reverse order.
 */
export async function resolveStaticContext<Env>(
  bp: ContextBlueprint<Env>,
  env: Env,
): Promise<{ ctx: Record<string, unknown>; dispose: () => Promise<void> }> {
  const merged: Record<string, unknown> = {}
  const disposers: Array<() => Promise<void>> = []
  const dispose = async (): Promise<void> => {
    for (let i = disposers.length - 1; i >= 0; i--) {
      try {
        await disposers[i]?.()
      } catch (err) {
        console.error("hyper: disposer failed:", err)
      }
    }
  }
  for (const f of bp.decorators) {
    let added: unknown
    try {
      added = await f(env)
    } catch (e) {
      // The next request starts over, so don't leave what was already opened behind.
      await dispose()
      throw e
    }
    if (added && typeof added === "object") {
      for (const [k, v] of Object.entries(added as Record<string, unknown>)) {
        merged[k] = v
        if (isAsyncDisposable(v)) {
          disposers.push(async () => {
            await (v as { [Symbol.asyncDispose]: () => PromiseLike<void> })[Symbol.asyncDispose]()
          })
        } else if (isDisposable(v)) {
          disposers.push(async () => {
            ;(v as { [Symbol.dispose]: () => void })[Symbol.dispose]()
          })
        }
      }
    }
  }
  return { ctx: merged, dispose }
}

/**
 * Sync-first per-request derive — avoids Promise allocation when zero
 * derivers are installed or when every deriver returns synchronously.
 */
export function applyDeriveSync<Env>(
  bp: ContextBlueprint<Env>,
  staticCtx: Record<string, unknown>,
  env: Env,
  req: Request,
): Record<string, unknown> | Promise<Record<string, unknown>> {
  const derives = bp.derives
  const len = derives.length
  if (len === 0) return staticCtx
  const ctx: Record<string, unknown> = { ...staticCtx }
  for (let i = 0; i < len; i++) {
    const res = derives[i]!({ ctx: ctx as unknown as AppContext, env, req })
    if (isThenable<unknown>(res)) {
      return finishDeriveAsync(res, derives, i + 1, ctx, env, req)
    }
    if (res && typeof res === "object") copyProps(ctx, res as Record<string, unknown>)
  }
  return ctx
}

async function finishDeriveAsync<Env>(
  first: PromiseLike<unknown>,
  derives: readonly DeriveFactory<Env>[],
  startIndex: number,
  ctx: Record<string, unknown>,
  env: Env,
  req: Request,
): Promise<Record<string, unknown>> {
  const firstVal = await first
  if (firstVal && typeof firstVal === "object") copyProps(ctx, firstVal as Record<string, unknown>)
  for (let i = startIndex; i < derives.length; i++) {
    const added = await derives[i]!({ ctx: ctx as unknown as AppContext, env, req })
    if (added && typeof added === "object") copyProps(ctx, added as Record<string, unknown>)
  }
  return ctx
}

function copyProps(target: Record<string, unknown>, source: Record<string, unknown>): void {
  const keys = Object.keys(source)
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!
    target[k] = source[k]
  }
}

/**
 * Apply per-request `derive()` to an already-static-decorated ctx.
 */
export async function applyDerive<Env>(
  bp: ContextBlueprint<Env>,
  staticCtx: Record<string, unknown>,
  env: Env,
  req: Request,
): Promise<Record<string, unknown>> {
  return applyDeriveSync(bp, staticCtx, env, req)
}

function isAsyncDisposable(v: unknown): boolean {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as Record<PropertyKey, unknown>)[Symbol.asyncDispose] === "function"
  )
}

function isDisposable(v: unknown): boolean {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as Record<PropertyKey, unknown>)[Symbol.dispose] === "function"
  )
}
