/** `hyper env` — validate declared env schemas against the environment without leaking values. */

import type { StandardSchemaV1 } from "@hyper/core"
import { type ParsedArgs, isJson } from "../args.ts"
import { resolveEntry } from "../entry.ts"
import { loadApp, loadComponentModule } from "../load-app.ts"

/**
 * `hyper env --check` — validate declared env schemas against the environment
 * and print variable names only (never values, so secrets can't leak to CI logs).
 *
 * `hyper env --unsafe-print` — resolve env against declared schemas and print
 * the merged values. Explicit opt-in for local debugging.
 */
export async function runEnvCheck(args: ParsedArgs): Promise<number> {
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
  const unsafe = args.flags["unsafe-print"] === true || args.flags.unsafePrint === true

  try {
    const core = await loadComponentModule<typeof import("@hyper/core")>("core")
    if (!core) {
      console.error("error: cannot find @hyper/core (run `hyper add core` first?)")
      return 2
    }
    const cfg = app.config
    const envConfigs = (cfg.plugins ?? [])
      .filter((p) => p.envConfig !== undefined)
      .map((p) => p.envConfig!)
    const schemas = envConfigs
      .map((c) => c.schema)
      .filter((s): s is StandardSchemaV1 => s !== undefined)
    if (schemas.length === 0) {
      if (isJson(args.flags)) {
        console.log(JSON.stringify({ ok: true, schema: false, keys: [] }))
      } else {
        console.log("no env schema")
      }
      return 0
    }

    const explicitSources = envConfigs
      .map((c) => c.source)
      .filter((s): s is Record<string, string | undefined> => s !== undefined)
    const source: Record<string, string | undefined> =
      explicitSources.length > 0 ? Object.assign({}, ...explicitSources) : process.env
    const merged = await core.parseEnv(schemas, source)

    if (unsafe) {
      console.log(JSON.stringify({ ...merged }, null, 2))
      return 0
    }

    const keys = collectKeys(merged)
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ ok: true, keys }))
    } else {
      console.log(keys.length > 0 ? `env ok (${keys.join(", ")})` : "env ok")
    }
    return 0
  } catch (e) {
    const body =
      e instanceof Error
        ? {
            error: {
              name: e.name,
              message: e.message,
              issues: "issues" in e ? e.issues : undefined,
            },
          }
        : { error: { message: String(e) } }
    if (isJson(args.flags)) console.log(JSON.stringify(body))
    else console.error("env check failed:", JSON.stringify(body, null, 2))
    return 1
  }
}

function collectKeys(obj: Record<string, unknown>, prefix = ""): string[] {
  const keys: string[] = []
  for (const k of Object.keys(obj)) {
    const path = prefix ? `${prefix}.${k}` : k
    const v = obj[k]
    if (v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Date)) {
      const nested = collectKeys(v as Record<string, unknown>, path)
      if (nested.length > 0) keys.push(...nested)
      else keys.push(path)
    } else {
      keys.push(path)
    }
  }
  return keys
}
