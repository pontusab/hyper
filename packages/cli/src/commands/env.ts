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
    const cfg = app.__config
    const schemas = collectEnvSchemas(cfg)
    if (schemas.length === 0) {
      if (isJson(args.flags)) {
        console.log(JSON.stringify({ ok: true, schema: false, keys: [] }))
      } else {
        console.log("no env schema")
      }
      return 0
    }

    const source = cfg.env?.source ?? process.env
    const merged = await core.parseEnv(schemas, source as Record<string, string | undefined>)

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
              issues: (e as unknown as { issues?: unknown }).issues,
            },
          }
        : { error: { message: String(e) } }
    if (isJson(args.flags)) console.log(JSON.stringify(body))
    else console.error("env check failed:", JSON.stringify(body, null, 2))
    return 1
  }
}

function collectEnvSchemas(cfg: {
  env?: { schema?: unknown } | { schema?: unknown }[]
}): import("@hyper/core").StandardSchemaV1[] {
  const schemas: import("@hyper/core").StandardSchemaV1[] = []
  const envCfg = (cfg as { env?: { schema?: unknown } }).env
  if (envCfg && typeof envCfg === "object" && "schema" in envCfg && envCfg.schema) {
    schemas.push(envCfg.schema as import("@hyper/core").StandardSchemaV1)
  }
  return schemas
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
