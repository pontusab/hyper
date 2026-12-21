import { readFile } from "node:fs/promises"
import { type ParsedArgs, isJson } from "../args.ts"

async function readOwnVersion(): Promise<string> {
  try {
    const url = new URL("../../package.json", import.meta.url)
    const raw = await readFile(url, "utf8")
    const v = (JSON.parse(raw) as { version?: string }).version
    if (typeof v === "string" && v.length > 0) return v
  } catch {
    // Fallback when package.json cannot be read (e.g. standalone binary).
  }
  return "1.0.0"
}

export async function runVersion(args: ParsedArgs): Promise<number> {
  const info = {
    hyper: await readOwnVersion(),
    bun: typeof Bun !== "undefined" ? Bun.version : "unknown",
    platform: process.platform,
    arch: process.arch,
  }
  if (isJson(args.flags)) {
    console.log(JSON.stringify(info))
    return 0
  }
  console.log(`hyper ${info.hyper}  |  bun ${info.bun}  |  ${info.platform}-${info.arch}`)
  return 0
}
