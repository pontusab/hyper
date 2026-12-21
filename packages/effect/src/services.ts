/** Request-scoped Effect services provided per request when `provideRequestContext` is enabled. */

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
