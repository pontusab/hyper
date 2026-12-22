/**
 * trpcToHyper — walks a tRPC router's procedure map and emits Hyper routes.
 * Used for migration: drop a tRPC router into a Hyper app with one call.
 *
 * We emit one POST route per procedure at `${prefix}/${procPath}`, body =
 * the raw tRPC input. Query-vs-mutation distinction is preserved via
 * `meta.trpc.type`.
 */

import { type CallableRoute, route } from "@hyper/core"
import { callProcedure, proceduresOf, statusOf } from "./call.ts"
import type { TrpcRouterLike, TrpcToHyperOptions } from "./types.ts"

export function trpcToHyper(
  router: TrpcRouterLike,
  opts: TrpcToHyperOptions = {},
): readonly CallableRoute[] {
  const prefix = (opts.prefix ?? "/trpc").replace(/\/+$/, "")
  const procedures = proceduresOf(router)

  const routes: CallableRoute[] = []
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
          const status = statusOf(e)
          if (status === undefined) throw e
          const { code, message } = e as { code: string; message: string }
          return Response.json({ error: { code, message } }, { status })
        }
      }) as CallableRoute
    routes.push(r)
  }
  return routes
}
