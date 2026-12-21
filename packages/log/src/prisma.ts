/**
 * Prisma $extends() compatible helper — adds per-query timing events.
 *
 * Usage:
 *   const prisma = new PrismaClient().$extends(prismaLogExtension(() => ctx.log))
 */

import type { LogBuilder } from "./types.ts"

type GetLog = () => LogBuilder | undefined

export function prismaLogExtension(getLog: GetLog): any {
  return {
    name: "@hyper/log",
    query: {
      $allOperations: async ({
        model,
        operation,
        query,
        args,
      }: {
        model?: string
        operation: string
        query: (args: any) => Promise<unknown>
        args: any
      }): Promise<unknown> => {
        const start = performance.now()
        const log = getLog()
        try {
          const out = await query(args)
          log
            ?.child("db.query")
            .set({ model, operation, took_ms: performance.now() - start })
            .finish()
          return out
        } catch (e) {
          log
            ?.child("db.query")
            .set({ model, operation, took_ms: performance.now() - start, err: String(e) })
            .level("error")
            .finish()
          throw e
        }
      },
    },
  }
}
