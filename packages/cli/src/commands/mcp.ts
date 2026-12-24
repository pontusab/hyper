/**
 * `hyper mcp` — serve the app over MCP (JSON-RPC) on localhost. `--host 0.0.0.0` exposes it
 *   to the network.
 * `hyper mcp --audit` — print the exposed surface without serving.
 * `hyper mcp --manifest` — write the manifest JSON to stdout.
 */

import { type ParsedArgs, isJson } from "../args.ts"
import { resolveEntry } from "../entry.ts"
import { loadApp, loadComponentModule, loadInstalledConverters } from "../load-app.ts"

function parsePort(raw: string | boolean | undefined): number | null {
  if (raw === undefined) return 5174
  if (typeof raw === "boolean") return null
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const port = Number(trimmed)
  return Number.isInteger(port) && port >= 0 && port <= 65_535 ? port : null
}

export async function runMcp(args: ParsedArgs): Promise<number> {
  if (args.flags.port !== undefined && parsePort(args.flags.port) === null) {
    console.error(
      `error: invalid --port "${String(args.flags.port)}" (expected an integer between 0 and 65535)`,
    )
    return 2
  }

  const entry = await resolveEntry(args.positional)
  if (!entry) {
    console.error("error: no entry file found")
    return 2
  }
  const app = await loadApp(entry)
  if (!app) {
    console.error(`error: no default/named 'app' export in ${entry}`)
    return 2
  }
  const mod = await loadComponentModule<typeof import("@hyper/mcp")>("mcp")
  if (!mod) {
    console.error("error: @hyper/mcp not installed in this project. Run `hyper add mcp` first.")
    return 2
  }

  if (args.flags.manifest === true) {
    const core = await loadComponentModule<typeof import("@hyper/core")>("core")
    if (!core) {
      console.error("error: cannot find @hyper/core (run `hyper add core` first?)")
      return 2
    }
    const manifest = core.toMCPManifest(app, { converters: await loadInstalledConverters() })
    console.log(JSON.stringify(manifest, null, 2))
    return 0
  }

  if (args.flags.audit === true) {
    const report = mod.auditMcp(app)
    if (isJson(args.flags)) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(mod.formatAuditHuman(report))
    }
    return 0
  }

  const rawPort = args.flags.port ?? process.env.PORT
  const port = parsePort(rawPort)
  if (port === null) {
    console.error(
      `error: invalid --port "${String(rawPort)}" (expected an integer between 0 and 65535)`,
    )
    return 2
  }

  const server = mod.mcpServer(app, { converters: await loadInstalledConverters() })
  const hostname = typeof args.flags.host === "string" ? args.flags.host : "localhost"
  const bun = Bun.serve({ port, hostname, fetch: server.handle })
  console.log(`MCP server listening on http://${bun.hostname}:${bun.port}`)
  return await new Promise<number>((resolve) => {
    const shutdown = (): void => {
      process.off("SIGTERM", shutdown)
      process.off("SIGINT", shutdown)
      bun.stop(false)
      resolve(0)
    }
    process.on("SIGTERM", shutdown)
    process.on("SIGINT", shutdown)
  })
}
