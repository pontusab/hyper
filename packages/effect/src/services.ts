/**
 * Request-scoped Effect services provided automatically to Effect handlers
 * and middleware when `provideRequestContext` is enabled (the default).
 *
 * Inside any `Effect.gen` — including deep domain services called by a route
 * handler — you can `yield* HyperRequest`, `yield* HyperContext`, or
 * `yield* HyperHandlerContext` without prop-drilling.
 */

import type { AppContext, InternalHandlerCtx } from "@hyper/core"
import { Context } from "effect"

/** Service identifier for the active Web `Request`. */
export interface HyperRequest {
  readonly _tag: "@hyper/effect/HyperRequest"
}

/** The active Web `Request` for the current HTTP invocation. */
export const HyperRequest: Context.Service<HyperRequest, Request> = Context.Service<
  HyperRequest,
  Request
>("@hyper/effect/HyperRequest")

/** Service identifier for Hyper's decorated / derived `AppContext`. */
export interface HyperContext {
  readonly _tag: "@hyper/effect/HyperContext"
}

/** Hyper's decorated / derived `AppContext` for the current request. */
export const HyperContext: Context.Service<HyperContext, AppContext> = Context.Service<
  HyperContext,
  AppContext
>("@hyper/effect/HyperContext")

/** Service identifier for the full Hyper handler context. */
export interface HyperHandlerContext {
  readonly _tag: "@hyper/effect/HyperHandlerContext"
}

/** The full Hyper handler context (`req`, `url`, `params`, `query`, `body`, `headers`, `cookies`, `ctx`). */
export const HyperHandlerContext: Context.Service<HyperHandlerContext, InternalHandlerCtx> =
  Context.Service<HyperHandlerContext, InternalHandlerCtx>("@hyper/effect/HyperHandlerContext")

/** Union of built-in request-scoped services automatically provided per request. */
export type HyperRequestServices = HyperRequest | HyperContext | HyperHandlerContext
