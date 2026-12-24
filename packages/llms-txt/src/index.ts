/**
 * @hyper/llms-txt — AI-native `/llms.txt` & `/llms-full.txt` plugin for Hyper.
 *
 * Introspects `app.routeList` once at boot (`plugin.build`) and pre-renders
 * both `/llms.txt` (concise llmstxt.org index) and `/llms-full.txt` (complete
 * Markdown reference including examples, errors, and MCP/action annotations)
 * into cached UTF-8 byte buffers + xxHash3 ETags.
 *
 * Per-request cost is effectively zero: one pathname match + ETag check.
 */

import { type HyperPlugin, type Route, requestPathname, xxh3 } from "@hyper/core"

export interface LlmsTxtSection {
  readonly title: string
  readonly content: string
}

export interface LlmsTxtLink {
  readonly title: string
  readonly url: string
  readonly description?: string
}

export interface LlmsTxtConfig {
  /** API title rendered as the H1 heading. Default: `"API Documentation"`. */
  readonly title?: string
  /** Concise blockquote summary rendered beneath the H1. */
  readonly description?: string
  /** Public base URL (e.g. `"https://api.example.com"`). */
  readonly baseUrl?: string
  /** Authentication notes included for AI agents & LLM consumers. */
  readonly auth?: string
  /** URL path for the concise index. Default: `"/llms.txt"`. */
  readonly path?: string
  /** URL path for the full reference. Set `false` to disable. Default: `"/llms-full.txt"`. */
  readonly fullPath?: string | false
  /** Additional external links (e.g. OpenAPI spec, docs, changelog). */
  readonly links?: readonly LlmsTxtLink[]
  /** Extra custom Markdown sections appended to the output. */
  readonly sections?: readonly LlmsTxtSection[]
  /** Filter which routes are projected. Internal routes (`meta.internal`) are always excluded. */
  readonly filter?: (route: Route) => boolean
  /** `Cache-Control` header value. Default: `"public, max-age=60"`. */
  readonly cacheControl?: string
}

export interface GeneratedLlmsTxt {
  readonly index: string
  readonly full: string
}

function groupByTag(routes: readonly Route[]): Map<string, Route[]> {
  const groups = new Map<string, Route[]>()
  for (let i = 0; i < routes.length; i++) {
    const r = routes[i]!
    const tag = r.meta.tags?.[0] ?? "Endpoints"
    let list = groups.get(tag)
    if (!list) {
      list = []
      groups.set(tag, list)
    }
    list.push(r)
  }
  return groups
}

/**
 * Pure generator that produces both `/llms.txt` and `/llms-full.txt` Markdown
 * from any Hyper route list.
 */
export function generateLlmsTxt(
  routes: readonly Route[],
  config: LlmsTxtConfig = {},
): GeneratedLlmsTxt {
  const title = config.title ?? "API Documentation"
  const baseUrl = config.baseUrl?.replace(/\/+$/, "")
  const fullPath = config.fullPath === undefined ? "/llms-full.txt" : config.fullPath
  const visible = routes.filter(
    (r) => !r.meta.internal && (config.filter ? config.filter(r) : true),
  )
  const grouped = groupByTag(visible)

  const headerLines: string[] = [`# ${title}`]
  if (config.description) {
    headerLines.push("", `> ${config.description}`)
  }
  if (baseUrl) {
    headerLines.push("", `Base URL: \`${baseUrl}\``)
  }
  if (config.auth) {
    headerLines.push("", "## Authentication", "", config.auth)
  }

  // Concise `/llms.txt` index
  const indexLines: string[] = [...headerLines]
  if (fullPath !== false || (config.links && config.links.length > 0)) {
    indexLines.push("", "## Resources", "")
    if (fullPath !== false) {
      const url = baseUrl ? `${baseUrl}${fullPath}` : fullPath
      indexLines.push(
        `- [Complete API Reference](${url}): Full endpoint schemas, errors, and examples`,
      )
    }
    if (config.links) {
      for (let i = 0; i < config.links.length; i++) {
        const l = config.links[i]!
        indexLines.push(
          l.description ? `- [${l.title}](${l.url}): ${l.description}` : `- [${l.title}](${l.url})`,
        )
      }
    }
  }

  for (const [tag, list] of grouped) {
    indexLines.push("", `## ${tag}`, "")
    for (let i = 0; i < list.length; i++) {
      const r = list[i]!
      const label = r.meta.name ? ` — ${r.meta.name}` : ""
      const dep = r.meta.deprecated ? " *(deprecated)*" : ""
      indexLines.push(`- \`${r.method} ${r.path}\`${label}${dep}`)
    }
  }

  if (config.sections) {
    for (let i = 0; i < config.sections.length; i++) {
      const s = config.sections[i]!
      indexLines.push("", `## ${s.title}`, "", s.content)
    }
  }

  // Complete `/llms-full.txt` reference
  const fullLines: string[] = [...headerLines]
  for (const [tag, list] of grouped) {
    fullLines.push("", `## ${tag}`)
    for (let i = 0; i < list.length; i++) {
      const r = list[i]!
      fullLines.push("", `### \`${r.method} ${r.path}\``)
      if (r.meta.name) fullLines.push("", r.meta.name)
      const metaBits: string[] = []
      if (r.meta.version) metaBits.push(`Version: \`${r.meta.version}\``)
      if (r.meta.deprecated) metaBits.push("Deprecated")
      if (r.meta.mcp && typeof r.meta.mcp === "object") {
        metaBits.push(`MCP tool: ${r.meta.mcp.description}`)
      }
      if (r.meta.action) metaBits.push("Server action")
      if (r.params) metaBits.push("Validated path params")
      if (r.query) metaBits.push("Validated query params")
      if (r.body) metaBits.push("Validated JSON body")
      if (r.headers) metaBits.push("Validated headers")
      if (metaBits.length > 0) {
        fullLines.push("", metaBits.map((b) => `- ${b}`).join("\n"))
      }

      if (r.errors && Object.keys(r.errors).length > 0) {
        fullLines.push(
          "",
          `Error codes: ${Object.keys(r.errors)
            .map((e) => `\`${e}\``)
            .join(", ")}`,
        )
      }

      if (r.meta.examples && r.meta.examples.length > 0) {
        for (let e = 0; e < r.meta.examples.length; e++) {
          const ex = r.meta.examples[e]!
          fullLines.push("", `Example (${ex.name}):`)
          if (ex.input) {
            fullLines.push("```json", JSON.stringify(ex.input, null, 2), "```")
          }
          if (ex.output) {
            fullLines.push("```json", JSON.stringify(ex.output, null, 2), "```")
          }
        }
      }
    }
  }

  if (config.sections) {
    for (let i = 0; i < config.sections.length; i++) {
      const s = config.sections[i]!
      fullLines.push("", `## ${s.title}`, "", s.content)
    }
  }

  return {
    index: `${indexLines.join("\n")}\n`,
    full: `${fullLines.join("\n")}\n`,
  }
}

interface PrebakedDoc {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly etag: string
  readonly headers: Readonly<Record<string, string>>
}

function prebake(markdown: string, cacheControl: string): PrebakedDoc {
  const encoded = new TextEncoder().encode(markdown)
  const bytes = new Uint8Array(new ArrayBuffer(encoded.byteLength))
  bytes.set(encoded)
  const etag = `W/"${xxh3(bytes)}"`
  return {
    bytes,
    etag,
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      "cache-control": cacheControl,
      etag,
      "content-length": bytes.byteLength.toString(),
    },
  }
}

function matchesIfNoneMatch(header: string, etagValue: string): boolean {
  const trimmed = header.trim()
  if (trimmed === "*") return true
  const target = etagValue.startsWith("W/") ? etagValue.slice(2) : etagValue
  for (const part of trimmed.split(",")) {
    let tag = part.trim()
    if (tag.startsWith("W/")) tag = tag.slice(2)
    if (tag === target) return true
  }
  return false
}

function servePrebaked(req: Request, doc: PrebakedDoc): Response {
  const inm = req.headers.get("if-none-match")
  if (inm !== null && matchesIfNoneMatch(inm, doc.etag)) {
    return new Response(null, {
      status: 304,
      headers: {
        etag: doc.etag,
        "cache-control": doc.headers["cache-control"]!,
      },
    })
  }
  return new Response(req.method === "HEAD" ? null : doc.bytes, {
    status: 200,
    headers: doc.headers,
  })
}

/**
 * Hyper plugin that compiles `/llms.txt` and `/llms-full.txt` per app instance
 * and serves them in `preRoute`.
 */
export function llmsTxt(config: LlmsTxtConfig = {}): HyperPlugin {
  const indexPath = config.path ?? "/llms.txt"
  const fullPath = config.fullPath === undefined ? "/llms-full.txt" : config.fullPath
  const cacheControl = config.cacheControl ?? "public, max-age=60"

  // `app()` runs `transformRoute` across an app's routes synchronously and then reads
  // `plugin.request` in `compileHooks()`, so capturing `pendingRoutes` inside the getter
  // isolates compiled docs per app instance even if one plugin object is reused.
  let pendingRoutes: Route[] = []

  return {
    name: "@hyper/llms-txt",
    scope: "root",
    transformRoute(route) {
      pendingRoutes.push(route)
      return route
    },
    get request() {
      const routes = pendingRoutes
      pendingRoutes = []
      let compiled: { readonly index: PrebakedDoc; readonly full: PrebakedDoc | null } | null = null
      const getDocs = () => {
        if (compiled === null) {
          const rendered = generateLlmsTxt(routes, config)
          compiled = {
            index: prebake(rendered.index, cacheControl),
            full: fullPath !== false ? prebake(rendered.full, cacheControl) : null,
          }
        }
        return compiled
      }
      return {
        preRoute({ req }: { readonly req: Request }) {
          if (req.method !== "GET" && req.method !== "HEAD") return undefined
          const pathname = requestPathname(req)
          if (pathname === indexPath) {
            return servePrebaked(req, getDocs().index)
          }
          if (fullPath !== false && pathname === fullPath) {
            const full = getDocs().full
            if (full !== null) return servePrebaked(req, full)
          }
          return undefined
        },
      }
    },
  }
}
