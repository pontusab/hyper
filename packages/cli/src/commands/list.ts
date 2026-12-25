/**
 * `hyper list [query]` / `hyper search <query>` — browse the registry catalog.
 *
 * Groups components by category when listing the full catalog, marks already
 * installed components from `hyper.lock.json`, and supports filtering by
 * substring query, `--category`, and `--installed`.
 */

import { type ParsedArgs, boolFlag, isJson, stringFlag } from "../args.ts"
import { readConfig, readLock } from "../config/index.ts"
import { createRegistryClient } from "../registry/index.ts"
import { formatPerfImpact } from "../registry/perf.ts"
import {
  CATEGORY_ORDER,
  categoryOf,
  createUI,
  resolveMode,
  sanitizeTerminal,
  shortHint,
} from "../ui/index.ts"

export async function runList(args: ParsedArgs): Promise<number> {
  const mode = resolveMode(args.flags)
  const ui = createUI(mode)
  const config = await readConfig()
  const client = createRegistryClient({
    url: config.registryUrl,
    offline: boolFlag(args.flags, "offline"),
  })

  const sp = ui.spinner()
  if (mode.format === "human" && !mode.quiet) {
    sp.start("Loading components…")
  }
  let index: Awaited<ReturnType<typeof client.getIndex>>
  try {
    index = await client.getIndex()
    sp.clear()
  } catch (err) {
    sp.fail(`Could not load registry catalog: ${(err as Error).message}`)
    return 1
  }

  const lock = await readLock()
  const installedSet = new Set(Object.keys(lock.components))
  const onlyInstalled = boolFlag(args.flags, "installed")
  const catFilter = stringFlag(args.flags, "category")?.toLowerCase()
  const q = args.positional[0]?.toLowerCase()

  const filtered = index.components.filter((c) => {
    if (onlyInstalled && !installedSet.has(c.name)) return false
    if (catFilter && !categoryOf(c.name).toLowerCase().includes(catFilter)) return false
    if (q) {
      return (
        c.name.toLowerCase().includes(q) ||
        c.title?.toLowerCase().includes(q) ||
        c.description.toLowerCase().includes(q) ||
        categoryOf(c.name).toLowerCase().includes(q) ||
        c.registryDeps.some((d) => d.toLowerCase().includes(q))
      )
    }
    return true
  })

  if (isJson(args.flags)) {
    console.log(
      JSON.stringify(
        filtered.map((c) => ({
          ...c,
          category: categoryOf(c.name),
          installed: installedSet.has(c.name),
        })),
        null,
        2,
      ),
    )
    return 0
  }

  if (filtered.length === 0) {
    const reason = q
      ? `no components matching "${q}"`
      : onlyInstalled
        ? "no components installed in this project yet"
        : "no components in registry"
    console.log(ui.out.dim(reason))
    return 0
  }

  if (mode.quiet) {
    for (const c of filtered) console.log(sanitizeTerminal(c.name))
    return 0
  }

  const s = ui.out
  console.log(
    `${s.bold(String(filtered.length))} components${installedSet.size > 0 ? s.dim(` · ${installedSet.size} installed`) : ""}\n`,
  )

  if (q || onlyInstalled || catFilter) {
    const rows = filtered.map((c) => {
      const safeName = sanitizeTerminal(c.name)
      return [
        installedSet.has(c.name) ? `${s.cyan(safeName)} ${s.green(s.sym.ok)}` : s.cyan(safeName),
        sanitizeTerminal(c.title ?? ""),
        s.dim(formatPerfImpact(c.perf)),
        s.dim(categoryOf(c.name)),
        s.dim(shortHint(sanitizeTerminal(c.description))),
      ]
    })
    ui.table(["name", "title", "impact", "category", "about"], rows)
  } else {
    const byCat = new Map<string, typeof filtered>()
    for (const c of filtered) {
      const cat = categoryOf(c.name)
      const list = byCat.get(cat) ?? []
      list.push(c)
      byCat.set(cat, list)
    }
    for (const cat of CATEGORY_ORDER) {
      const items = byCat.get(cat)
      if (!items || items.length === 0) continue
      console.log(s.bold(cat))
      const rows = items.map((c) => {
        const safeName = sanitizeTerminal(c.name)
        return [
          installedSet.has(c.name) ? `${s.cyan(safeName)} ${s.green(s.sym.ok)}` : s.cyan(safeName),
          sanitizeTerminal(c.title ?? ""),
          s.dim(formatPerfImpact(c.perf)),
          s.dim(shortHint(sanitizeTerminal(c.description))),
        ]
      })
      ui.table(["name", "title", "impact", "about"], rows, { indent: "  " })
      console.log()
    }
  }

  console.log(`${s.dim("Add with")} ${s.cmd("hyper add")}`)
  return 0
}
