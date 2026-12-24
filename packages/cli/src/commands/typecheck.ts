/** `hyper typecheck` — run Bun's built-in TypeScript checker against the project. */

import { spawn } from "node:child_process"
import type { ParsedArgs } from "../args.ts"

export async function runTypecheck(args: ParsedArgs): Promise<number> {
  const tsconfig = typeof args.flags.p === "string" ? args.flags.p : "tsconfig.json"
  const checkArgs = ["check", "--no-script", "-p", tsconfig]
  if (args.flags.aot === true) checkArgs.push("--aot")
  if (args.flags.explain === true) checkArgs.push("--explain=text")
  else if (typeof args.flags.explain === "string") checkArgs.push(`--explain=${args.flags.explain}`)
  for (const pos of args.positional) checkArgs.push(pos)

  return new Promise((res) => {
    const child = spawn("bun", checkArgs, { stdio: "inherit" })
    child.on("exit", (code) => res(code ?? 1))
    child.on("error", () => res(1))
  })
}
