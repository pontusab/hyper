import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { benchmarkMarkdown, reactBenchmarkMarkdown } from "./benchmark-table"
import { DOCS_NAV, type DocNavItem, FLAT_DOCS, normalizeSlug } from "./docs"
import { DESCRIPTION, HOME_HEADLINE, SITE_URL } from "./site"

const DOCS_DIR = join(process.cwd(), "content", "docs")

interface ParsedMdx {
  readonly title: string
  readonly description: string
  readonly body: string
}

function parseFrontmatter(source: string): ParsedMdx {
  const normalized = source.replace(/\r\n?/g, "\n")
  if (!normalized.startsWith("---\n")) {
    return { title: "", description: "", body: normalized.trim() }
  }
  const endIdx = normalized.indexOf("\n---\n", 4)
  if (endIdx === -1) {
    return { title: "", description: "", body: normalized.trim() }
  }
  const fm = normalized.slice(4, endIdx)
  const body = normalized.slice(endIdx + 5).trim()
  let title = ""
  let description = ""
  for (const line of fm.split("\n")) {
    const colon = line.indexOf(":")
    if (colon === -1) continue
    const key = line.slice(0, colon).trim()
    const val = line
      .slice(colon + 1)
      .trim()
      .replace(/^["']|["']$/g, "")
    if (key === "title") title = val
    else if (key === "description") description = val
  }
  return { title, description, body }
}

/**
 * Converts MDX custom components into clean, token-efficient Markdown
 * suitable for LLM ingestion and clipboard copying.
 */
function mdxToCleanMarkdown(source: string, heading?: string): string {
  const { title: ownTitle, description, body } = parseFrontmatter(source)
  const title = heading ?? ownTitle

  let cleaned = body
    // Expand <CreateCommand command="..." /> into a plain bash fence.
    .replace(
      /<CreateCommand\s+command="([^"]+)"\s*\/>/g,
      (_m, cmd: string) => `\`\`\`bash\n${cmd}\n\`\`\``,
    )
    .replace(/<CreateCommand\s*\/>/g, "```bash\nbun create hyper app\n```")
    // Expand <AgentToolSetup /> into concise setup instructions.
    .replace(
      /<AgentToolSetup\s*\/>/g,
      [
        "```bash",
        "# Install Hyper agent rules (AGENTS.md)",
        "bunx hyper add agent-rules",
        "",
        "# Connect the hosted registry MCP server (any MCP client: https://hyperjs.ai/mcp)",
        "grok mcp add --transport http hyper https://hyperjs.ai/mcp",
        "claude mcp add --transport http hyper https://hyperjs.ai/mcp",
        "```",
      ].join("\n"),
    )
    .replace(/<BenchmarkTable\s*\/>/g, () => benchmarkMarkdown())
    .replace(/<ReactBenchmarkTable\s*\/>/g, () => reactBenchmarkMarkdown())
    // Unwrap <HumanOnly> and <AgentOnly> tags cleanly.
    .replace(/<\/?(?:HumanOnly|AgentOnly)>/g, "")
    // Convert <Callout title="..." ...>...</Callout> into a Markdown blockquote.
    .replace(
      /<Callout(?:\s+[^>]*?title="([^"]+)"[^>]*)?[^>]*>([\s\S]*?)<\/Callout>/g,
      (_m, calloutTitle: string | undefined, inner: string) => {
        const text = inner
          .trim()
          .split("\n")
          .map((l) => l.trim())
          .filter(Boolean)
          .join(" ")
        return calloutTitle ? `> **${calloutTitle}**: ${text}` : `> ${text}`
      },
    )
    // Strip code fence title="..." metadata attributes for clean raw Markdown.
    .replace(/```(\w+)\s+title="[^"]+"/g, "```$1")
    .replace(/\n{3,}/g, "\n\n")
    .trim()

  const header: string[] = []
  if (title) header.push(`# ${title}`)
  if (description) header.push("", `> ${description}`)
  if (header.length > 0) {
    cleaned = `${header.join("\n")}\n\n${cleaned}`
  }
  return `${cleaned}\n`
}

/** Package pages keep the import name next to the display name: `JWT auth (@hyper/auth-jwt)`. */
function markdownTitle(item: DocNavItem): string {
  return item.packageId ? `${item.title} (${item.packageId})` : item.title
}

export async function readDocMarkdown(slugParts?: readonly string[]): Promise<string | null> {
  const slug = normalizeSlug(slugParts)
  const item = FLAT_DOCS.find((d) => d.slug === slug)
  if (!item) return null

  const file = slug === "" ? "index.mdx" : `${slug}.mdx`
  try {
    const raw = await readFile(join(DOCS_DIR, file), "utf8")
    return mdxToCleanMarkdown(raw, item.packageId && markdownTitle(item))
  } catch {
    return null
  }
}

export function docMarkdownHref(slug: string): string {
  return slug === "" ? "/docs.md" : `/docs/${slug}.md`
}

export async function buildLlmsTxt(): Promise<string> {
  const lines: string[] = [
    "# Hyper",
    "",
    `> ${HOME_HEADLINE}. ${DESCRIPTION}`,
    "",
    "Hyper is an open-source (MIT) API framework that runs on Bun. Routes compile onto `Bun.serve({ routes })` with Standard Schema validation and request-boundary security defaults (plus opt-in `STRICT_SECURITY` headers). Components are copied into your repository as TypeScript source.",
    "",
    "## Quick start for coding agents",
    "",
    "- Scaffold a new project: `bun create hyper my-api`",
    "- Install agent instructions (`AGENTS.md`): `hyper add agent-rules`",
    "- Add any component into `src/hyper/<name>/`: `hyper add <name>`",
    "- Hosted registry MCP server (JSON-RPC 2.0): `https://hyperjs.ai/mcp`",
    "- Complete docs bundle in a single file: `https://hyperjs.ai/llms-full.txt`",
    "- Every documentation page is available as clean Markdown by appending `.md` to its URL.",
    "",
    "## Core conventions",
    "",
    "- Default-export `new Hyper()` in `src/app.ts` so Bun auto-serves without calling `.listen()`.",
    "- Always return through `@hyper/core` response helpers (`ok`, `created`, `notFound`, `noContent`, etc.).",
    "- Always validate route `params`, `query`, `body`, and `headers` with a Standard Schema library (`valibot`, `zod`, `arktype`).",
    "- Verify changes with `bun check && bun test` using in-process `app.fetch(new Request(...))` tests.",
  ]

  for (const group of DOCS_NAV) {
    lines.push("", `## ${group.title}`, "")
    for (const item of group.items) {
      const mdPath = docMarkdownHref(item.slug)
      const file = item.slug === "" ? "index.mdx" : `${item.slug}.mdx`
      let desc = ""
      try {
        const raw = await readFile(join(DOCS_DIR, file), "utf8")
        desc = parseFrontmatter(raw).description
      } catch {
        // Ignore missing description
      }
      lines.push(
        desc
          ? `- [${markdownTitle(item)}](${SITE_URL}${mdPath}): ${desc}`
          : `- [${markdownTitle(item)}](${SITE_URL}${mdPath})`,
      )
    }
  }

  return `${lines.join("\n")}\n`
}

export async function buildLlmsFullTxt(): Promise<string> {
  const sections: string[] = [
    "# Hyper — Complete Documentation",
    "",
    "> Complete Markdown documentation for Hyper and all official packages. Source index: https://hyperjs.ai/llms.txt",
  ]

  for (const item of FLAT_DOCS) {
    const slugParts = item.slug === "" ? [] : item.slug.split("/")
    const md = await readDocMarkdown(slugParts)
    if (!md) continue
    sections.push(
      "",
      "---",
      "",
      `<!-- Source: ${SITE_URL}${docMarkdownHref(item.slug)} -->`,
      "",
      md.trim(),
    )
  }

  return `${sections.join("\n")}\n`
}
