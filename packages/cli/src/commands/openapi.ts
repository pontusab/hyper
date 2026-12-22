/**
 * `hyper openapi [out]` — emits openapi.json for the current app.
 *
 * Dynamically imports @hyper/openapi so consumers without it installed
 * don't incur the dependency. Falls back to `app.toOpenAPI()` (core).
 */

import { mkdir, writeFile } from "node:fs/promises"
import { dirname, resolve } from "node:path"
import type { SchemaConverter } from "@hyper/openapi"
import type { ParsedArgs } from "../args.ts"
import { isJson } from "../args.ts"
import { resolveEntry } from "../entry.ts"
import { loadApp, loadComponentModule } from "../load-app.ts"

const CONVERTERS = [
  ["openapi-valibot", "valibotConverter"],
  ["openapi-zod", "zodConverter"],
  ["openapi-arktype", "arktypeConverter"],
] as const

/** Use whichever `openapi-*` converters the project has installed. */
async function loadInstalledConverters(): Promise<SchemaConverter[]> {
  const found: SchemaConverter[] = []
  for (const [component, exportName] of CONVERTERS) {
    const m = await loadComponentModule<Record<string, SchemaConverter | undefined>>(component)
    const converter = m?.[exportName]
    if (converter !== undefined) found.push(converter)
  }
  return found
}

export async function runOpenapi(args: ParsedArgs): Promise<number> {
  const entry = await resolveEntry(args.positional.slice(1))
  if (!entry) {
    console.error("error: no entry file found")
    return 2
  }
  const app = await loadApp(entry)
  if (!app) {
    console.error("error: entry did not export a Hyper app")
    return 2
  }

  // Prefer the @hyper/openapi component if installed (richer schema converters);
  // fall back to core's built-in projector otherwise.
  const rawOpenapiVersion =
    typeof args.flags["openapi-version"] === "string" ? args.flags["openapi-version"] : undefined
  const openapiVersion =
    rawOpenapiVersion === "3.1.0" || rawOpenapiVersion === "3.1.1" || rawOpenapiVersion === "3.2.0"
      ? rawOpenapiVersion
      : undefined
  if (rawOpenapiVersion !== undefined && openapiVersion === undefined) {
    console.error(
      `error: unsupported --openapi-version "${rawOpenapiVersion}" (expected 3.1.0, 3.1.1, or 3.2.0)`,
    )
    return 2
  }

  let doc: unknown
  const m = await loadComponentModule<typeof import("@hyper/openapi")>("openapi")
  if (m) {
    const converters = await loadInstalledConverters()
    doc = m.generate(app, {
      ...(converters.length > 0 && { converters }),
      ...(typeof args.flags.title === "string" && { title: args.flags.title }),
      ...(typeof args.flags.version === "string" && { version: args.flags.version }),
      ...(openapiVersion !== undefined && { openapiVersion }),
    })
  } else {
    doc = app.toOpenAPI({
      ...(typeof args.flags.title === "string" && { title: args.flags.title }),
      ...(typeof args.flags.version === "string" && { version: args.flags.version }),
      ...(openapiVersion !== undefined && { openapiVersion }),
    })
  }

  const out = args.positional[0]
  if (!out) {
    console.log(isJson(args.flags) ? JSON.stringify(doc) : JSON.stringify(doc, null, 2))
    return 0
  }
  const abs = resolve(process.cwd(), out)
  await mkdir(dirname(abs), { recursive: true })
  await writeFile(abs, `${JSON.stringify(doc, null, 2)}\n`)
  console.log(`wrote ${abs}`)
  return 0
}
