/** `hyper dev` — run the app with Bun native hot reload and built-in typecheck. */

import { type ChildProcess, spawn } from "node:child_process"
import type { ParsedArgs } from "../args.ts"
import { resolveEntry } from "../entry.ts"

/**
 * `hyper dev` — run the app with Bun 1.5 native hot reload + built-in typecheck.
 *
 * Uses `bun --hot --check` so hot reload and TypeScript 7 type checking run
 * natively inside Bun with zero external watcher processes.
 *
 * Flags:
 *   --test     also run `bun test --watch` in a sibling process
 *   --no-types skip `--check` on reload
 */
export async function runDev(args: ParsedArgs): Promise<number> {
  const entry = await resolveEntry(args.positional)
  if (!entry) {
    console.error("error: no entry file found (tried src/app.ts, app.ts, src/index.ts)")
    return 2
  }
  const children: ChildProcess[] = []
  const runTypes = args.flags.types !== false && args.flags["no-types"] !== true
  const bunArgs = runTypes ? ["--hot", "--check", entry] : ["--hot", entry]
  const bun = spawn("bun", bunArgs, { stdio: "inherit" })
  children.push(bun)

  if (args.flags.test === true) {
    const test = spawn("bun", ["test", "--watch"], { stdio: "inherit" })
    test.on("error", () => {})
    children.push(test)
  }

  const cleanup = (): void => {
    for (const c of children) c.kill("SIGTERM")
  }
  process.on("SIGINT", cleanup)
  process.on("SIGTERM", cleanup)
  return new Promise<number>((res) => {
    let settled = false
    const finish = (code: number): void => {
      if (settled) return
      settled = true
      process.off("SIGINT", cleanup)
      process.off("SIGTERM", cleanup)
      for (const c of children) if (c !== bun) c.kill("SIGTERM")
      res(code)
    }
    bun.on("error", (err) => {
      console.error(`error: failed to start bun: ${err.message}`)
      finish(1)
    })
    bun.on("exit", (code) => {
      finish(code ?? 0)
    })
  })
}
