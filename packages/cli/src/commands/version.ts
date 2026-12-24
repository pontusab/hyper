/** `hyper version` — print CLI, Bun runtime, and platform version details. */

import { readFile } from "node:fs/promises"
import { type ParsedArgs, isJson } from "../args.ts"
import { createUI, resolveMode } from "../ui/index.ts"

export async function readCliVersion(): Promise<string> {
  try {
    const url = new URL("../../package.json", import.meta.url)
    const raw = await readFile(url, "utf8")
    const v = (JSON.parse(raw) as { version?: string }).version
    if (typeof v === "string" && v.length > 0) return v
  } catch {
    // Fallback when package.json cannot be read (e.g. standalone binary).
  }
  return "1.4.0"
}

export async function runVersion(args: ParsedArgs): Promise<number> {
  const mode = resolveMode(args.flags)
  const ui = createUI(mode)
  const info = {
    hyper: await readCliVersion(),
    bun: typeof Bun !== "undefined" ? Bun.version : "unknown",
    platform: process.platform,
    arch: process.arch,
  }
  if (isJson(args.flags)) {
    console.log(JSON.stringify(info))
    return 0
  }
  const s = ui.out
  console.log(
    `${s.bold(s.cyan("hyper"))} ${s.bold(info.hyper)}  ${s.gray(s.sym.dot)}  ${s.dim("bun")} ${info.bun}  ${s.gray(s.sym.dot)}  ${s.dim(`${info.platform}-${info.arch}`)}`,
  )
  return 0
}
