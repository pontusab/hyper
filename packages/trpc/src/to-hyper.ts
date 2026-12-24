/**
 * trpcToHyper — walks a tRPC router's procedure map and emits Hyper routes.
 * Used for migration: drop a tRPC router into a Hyper app with one call.
 *
 * We emit one POST route per procedure at `${prefix}/${procPath}`, body =
 * the raw tRPC input. Query-vs-mutation distinction is preserved via
 * `meta.trpc.type`.
 */

import { type TypedRoute, route } from "@hyper/core"
import { callProcedure, mapTrpcError, proceduresOf } from "./call.ts"
import type { TrpcRouterLike, TrpcToHyperOptions } from "./types.ts"

export function trpcToHyper(
  router: TrpcRouterLike,
  opts: TrpcToHyperOptions = {},
): readonly TypedRoute[] {
  const prefix = (opts.prefix ?? "/trpc").replace(/\/+$/, "")
  const procedures = proceduresOf(router)

  const routes: TypedRoute[] = []
  for (const [procName, proc] of Object.entries(procedures)) {
    const type = proc._def?.type ?? "mutation"
    const meta = {
      name: procName,
      trpc: { type },
      ...(opts.mapMeta ? opts.mapMeta(procName, proc) : {}),
    }
    const r = route
      .post(`${prefix}/${procName}`)
      .meta(meta)
      .handle(async (c) => {
        const input = (c.body as { input?: unknown } | undefined)?.input
        try {
          const data = await callProcedure(proc, {
            path: procName,
            type,
            input,
            ctx: c.ctx,
            signal: c.req.signal,
          })
          return { result: { data } }
        } catch (e) {
          const mapped = mapTrpcError(e)
          if (!mapped) throw e
          if (mapped.isServerError) {
            console.error(`hyper: tRPC procedure "${procName}" failed:`, e)
          }
          return Response.json(
            { error: { code: mapped.code, message: mapped.message } },
            { status: mapped.status },
          )
        }
      }) as TypedRoute
    routes.push(r)
  }
  return routes
}
