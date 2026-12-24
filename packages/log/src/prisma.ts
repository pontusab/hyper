/**
 * Prisma $extends() compatible helper — adds per-query timing events.
 *
 * Usage:
 *   const prisma = new PrismaClient().$extends(prismaLogExtension(() => ctx.log))
 */

import type { LogBuilder } from "./types.ts"

type GetLog = () => LogBuilder | undefined

export interface PrismaOperationParams {
  readonly model?: string
  readonly operation: string
  readonly args: unknown
  readonly query: (args: unknown) => Promise<unknown>
}

export interface PrismaLogExtension {
  readonly name: "@hyper/log"
  readonly query: {
    readonly $allOperations: (params: PrismaOperationParams) => Promise<unknown>
  }
}

export function prismaLogExtension(getLog: GetLog): PrismaLogExtension {
  return {
    name: "@hyper/log",
    query: {
      $allOperations: async ({
        model,
        operation,
        query,
        args,
      }: PrismaOperationParams): Promise<unknown> => {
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
