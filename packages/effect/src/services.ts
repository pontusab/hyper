/** Request-scoped and server-scoped Effect services provided by `@hyper/effect`. */

import type { AppContext, InternalHandlerCtx } from "@hyper/core"
import type { Server } from "bun"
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

/** Service identifier for the live `Bun.Server` managed by `serverLayer(...)`. */
export interface HyperServer {
  readonly _tag: "@hyper/effect/HyperServer"
}

/** Effect `Context.Service` tag exposing the running `Bun.Server` inside `serverLayer(...)`. */
export const HyperServer: Context.Service<HyperServer, Server<unknown> | undefined> =
  Context.Service<HyperServer, Server<unknown> | undefined>("@hyper/effect/HyperServer")

/** Union of built-in request-scoped services automatically provided per request. */
export type HyperRequestServices = HyperRequest | HyperContext | HyperHandlerContext
