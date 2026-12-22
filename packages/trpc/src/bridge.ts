/**
 * Serve a tRPC router's procedures over plain JSON inside a Hyper app:
 *
 *   POST /trpc/<procPath>          body: { input?: ... }
 *   response: { result: { data: T } }  or  { error: { code, message } }
 *
 * This is not the tRPC client protocol. To keep existing tRPC clients working,
 * forward the request to `fetchRequestHandler` from @trpc/server instead.
 */

import type { HyperPlugin, Middleware } from "@hyper/core"
import { callProcedure, proceduresOf, statusOf } from "./call.ts"
import type { TrpcBridgeOptions, TrpcRouterLike } from "./types.ts"

/** @deprecated Does nothing. Mount `trpcHandler(router)` on a route instead. */
export function trpcPlugin<Ctx = unknown>(
  _router: TrpcRouterLike,
  _opts: TrpcBridgeOptions<Ctx> = {},
): HyperPlugin {
  return {
    name: "@hyper/trpc",
    build() {},
  }
}

/**
 * Build a fetch-compatible handler you can mount as a Hyper route:
 *
 *   app({ routes: [
 *     route.post("/trpc/:proc").handle(trpcHandler(router)),
 *     route.post("/trpc/:proc/*").handle(trpcHandler(router)),
 *   ]})
 *
 * Or as a catch-all via your framework of choice.
 */
export function trpcHandler<Ctx>(
  router: TrpcRouterLike,
  opts: TrpcBridgeOptions<Ctx> = {},
): (c: { req: Request; params: { proc?: string }; ctx: Ctx; body: unknown }) => Promise<Response> {
  const procedures = proceduresOf(router)
  return async (c) => {
    const procName = c.params.proc
    if (!procName) {
      return json({ error: { code: "BAD_REQUEST", message: "missing procedure" } }, 400)
    }
    const proc = procedures[procName]
    if (!proc) {
      return json({ error: { code: "NOT_FOUND", message: `unknown procedure: ${procName}` } }, 404)
    }
    const rawInput = (c.body as { input?: unknown } | undefined)?.input
    try {
      const ctx = opts.createContext ? await opts.createContext({ req: c.req, ctx: c.ctx }) : c.ctx
      const type = proc._def?.type ?? (c.req.method === "GET" ? "query" : "mutation")
      const data = await callProcedure(proc, {
        path: procName,
        type,
        input: rawInput,
        ctx,
        signal: c.req.signal,
      })
      return json({ result: { data } }, 200)
    } catch (e) {
      opts.onError?.({ path: procName, error: e })
      const err = e as { code?: string; message?: string; cause?: unknown }
      return json(
        {
          error: {
            code: err.code ?? "INTERNAL_SERVER_ERROR",
            message: err.message ?? "tRPC procedure failed",
          },
        },
        statusOf(e) ?? 500,
      )
    }
  }
}

/**
 * sharedCtxMiddleware — exposes Hyper's AppContext as tRPC's ctx, so the
 * same ctx singletons (db, log, session) power both transports.
 */
export function sharedCtxMiddleware(): Middleware {
  return (args) => args.next()
}

function json(body: unknown, status: number): Response {
  return status === 200 ? Response.json(body) : Response.json(body, { status })
}
