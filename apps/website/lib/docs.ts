import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { compileMDX } from "next-mdx-remote/rsc"
import type { ReactElement } from "react"
import rehypeSlug from "rehype-slug"
import remarkGfm from "remark-gfm"
import { mdxComponents } from "@/components/mdx-components"

export interface DocNavItem {
  readonly slug: string
  readonly title: string
  readonly href: string
  readonly icon?: string
}

export interface DocNavGroup {
  readonly title: string
  readonly collapsible?: boolean
  readonly defaultCollapsed?: boolean
  readonly overviewHref?: string
  readonly overviewLabel?: string
  readonly items: readonly DocNavItem[]
}

export const DOCS_NAV: readonly DocNavGroup[] = [
  {
    title: "Getting Started",
    items: [
      { slug: "", title: "Introduction", href: "/docs" },
      { slug: "quick-start", title: "Quick Start", href: "/docs/quick-start" },
      { slug: "cli", title: "CLI", href: "/docs/cli" },
      { slug: "comparison", title: "Comparison", href: "/docs/comparison" },
      { slug: "benchmarks", title: "Benchmarks", href: "/docs/benchmarks" },
    ],
  },
  {
    title: "Core",
    items: [
      { slug: "routing", title: "Routing", href: "/docs/routing" },
      { slug: "context", title: "Context & Responses", href: "/docs/context" },
      { slug: "validation", title: "Validation", href: "/docs/validation" },
      { slug: "middleware", title: "Middleware & Lifecycle", href: "/docs/middleware" },
      { slug: "errors", title: "Error Handling", href: "/docs/errors" },
    ],
  },
  {
    title: "Production",
    items: [
      { slug: "security", title: "Security Defaults", href: "/docs/security" },
      { slug: "testing", title: "Testing", href: "/docs/testing" },
      { slug: "deploy", title: "Build & Deploy", href: "/docs/deploy" },
    ],
  },
  {
    title: "Ecosystem",
    items: [
      { slug: "client", title: "Typed Client", href: "/docs/client" },
      { slug: "openapi", title: "OpenAPI", href: "/docs/openapi" },
      { slug: "mcp", title: "MCP", href: "/docs/mcp" },
      { slug: "auth", title: "Auth & Sessions", href: "/docs/auth" },
      { slug: "databases", title: "Databases", href: "/docs/databases" },
      { slug: "registry", title: "Registry", href: "/docs/registry" },
    ],
  },
  {
    title: "Packages",
    collapsible: true,
    defaultCollapsed: false,
    overviewHref: "/docs/packages",
    overviewLabel: "All packages",
    items: [
      { slug: "packages/core", title: "@hyper/core", href: "/docs/packages/core", icon: "core" },
      {
        slug: "packages/agent-rules",
        title: "agent-rules",
        href: "/docs/packages/agent-rules",
        icon: "agent-rules",
      },
      {
        slug: "packages/api-key",
        title: "@hyper/api-key",
        href: "/docs/packages/api-key",
        icon: "api-key",
      },
      {
        slug: "packages/auth-jwt",
        title: "@hyper/auth-jwt",
        href: "/docs/packages/auth-jwt",
        icon: "auth-jwt",
      },
      {
        slug: "packages/basic-auth",
        title: "@hyper/basic-auth",
        href: "/docs/packages/basic-auth",
        icon: "basic-auth",
      },
      {
        slug: "packages/cache",
        title: "@hyper/cache",
        href: "/docs/packages/cache",
        icon: "cache",
      },
      {
        slug: "packages/circuit-breaker",
        title: "@hyper/circuit-breaker",
        href: "/docs/packages/circuit-breaker",
        icon: "circuit-breaker",
      },
      { slug: "packages/cli", title: "@usehyper/cli", href: "/docs/packages/cli", icon: "cli" },
      {
        slug: "packages/client",
        title: "@hyper/client",
        href: "/docs/packages/client",
        icon: "client",
      },
      {
        slug: "packages/compress",
        title: "@hyper/compress",
        href: "/docs/packages/compress",
        icon: "compress",
      },
      {
        slug: "packages/context-storage",
        title: "@hyper/context-storage",
        href: "/docs/packages/context-storage",
        icon: "context-storage",
      },
      { slug: "packages/cors", title: "@hyper/cors", href: "/docs/packages/cors", icon: "cors" },
      {
        slug: "packages/create-hyper",
        title: "create-hyper",
        href: "/docs/packages/create-hyper",
        icon: "create-hyper",
      },
      { slug: "packages/cron", title: "@hyper/cron", href: "/docs/packages/cron", icon: "cron" },
      { slug: "packages/csp", title: "@hyper/csp", href: "/docs/packages/csp", icon: "csp" },
      {
        slug: "packages/dev-mcp",
        title: "@hyper/dev-mcp",
        href: "/docs/packages/dev-mcp",
        icon: "dev-mcp",
      },
      {
        slug: "packages/effect",
        title: "@hyper/effect",
        href: "/docs/packages/effect",
        icon: "effect",
      },
      { slug: "packages/etag", title: "@hyper/etag", href: "/docs/packages/etag", icon: "etag" },
      {
        slug: "packages/health",
        title: "@hyper/health",
        href: "/docs/packages/health",
        icon: "health",
      },
      {
        slug: "packages/idempotency",
        title: "@hyper/idempotency",
        href: "/docs/packages/idempotency",
        icon: "idempotency",
      },
      {
        slug: "packages/ip-filter",
        title: "@hyper/ip-filter",
        href: "/docs/packages/ip-filter",
        icon: "ip-filter",
      },
      {
        slug: "packages/llms-txt",
        title: "@hyper/llms-txt",
        href: "/docs/packages/llms-txt",
        icon: "llms-txt",
      },
      { slug: "packages/log", title: "@hyper/log", href: "/docs/packages/log", icon: "log" },
      { slug: "packages/mcp", title: "@hyper/mcp", href: "/docs/packages/mcp", icon: "mcp" },
      {
        slug: "packages/msgpack",
        title: "@hyper/msgpack",
        href: "/docs/packages/msgpack",
        icon: "msgpack",
      },
      {
        slug: "packages/openapi",
        title: "@hyper/openapi",
        href: "/docs/packages/openapi",
        icon: "openapi",
      },
      {
        slug: "packages/openapi-arktype",
        title: "@hyper/openapi-arktype",
        href: "/docs/packages/openapi-arktype",
        icon: "openapi-arktype",
      },
      {
        slug: "packages/openapi-valibot",
        title: "@hyper/openapi-valibot",
        href: "/docs/packages/openapi-valibot",
        icon: "openapi-valibot",
      },
      {
        slug: "packages/openapi-zod",
        title: "@hyper/openapi-zod",
        href: "/docs/packages/openapi-zod",
        icon: "openapi-zod",
      },
      { slug: "packages/otel", title: "@hyper/otel", href: "/docs/packages/otel", icon: "otel" },
      {
        slug: "packages/proxy",
        title: "@hyper/proxy",
        href: "/docs/packages/proxy",
        icon: "proxy",
      },
      {
        slug: "packages/rate-limit",
        title: "@hyper/rate-limit",
        href: "/docs/packages/rate-limit",
        icon: "rate-limit",
      },
      {
        slug: "packages/session",
        title: "@hyper/session",
        href: "/docs/packages/session",
        icon: "session",
      },
      {
        slug: "packages/static",
        title: "@hyper/static",
        href: "/docs/packages/static",
        icon: "static",
      },
      {
        slug: "packages/subscribe",
        title: "@hyper/subscribe",
        href: "/docs/packages/subscribe",
        icon: "subscribe",
      },
      {
        slug: "packages/testing",
        title: "@hyper/testing",
        href: "/docs/packages/testing",
        icon: "testing",
      },
      {
        slug: "packages/timing",
        title: "@hyper/timing",
        href: "/docs/packages/timing",
        icon: "timing",
      },
      { slug: "packages/trpc", title: "@hyper/trpc", href: "/docs/packages/trpc", icon: "trpc" },
      {
        slug: "packages/webhook",
        title: "@hyper/webhook",
        href: "/docs/packages/webhook",
        icon: "webhook",
      },
    ],
  },
]

export const FLAT_DOCS: readonly DocNavItem[] = DOCS_NAV.flatMap((g) => g.items)

export interface DocFrontmatter {
  readonly title: string
  /** Search result title. Falls back to `title`, which is the visible H1. */
  readonly seoTitle: string
  readonly description: string
}

export interface TocHeading {
  readonly id: string
  readonly text: string
  readonly level: 2 | 3
  /** Set when the heading sits inside `<HumanOnly>` or `<AgentOnly>`. */
  readonly audience?: "human" | "agent"
}

export interface CompiledDoc {
  readonly slug: string
  readonly href: string
  readonly group: string
  readonly frontmatter: DocFrontmatter
  readonly content: ReactElement
  readonly toc: readonly TocHeading[]
  readonly prev: DocNavItem | null
  readonly next: DocNavItem | null
}

const DOCS_DIR = join(process.cwd(), "content", "docs")

/**
 * Matches github-slugger / rehype-slug heading ids so TOC anchor links
 * resolve cleanly to the rendered heading elements.
 */
function slugifyHeading(text: string): string {
  return (
    text
      .toLowerCase()
      .trim()
      .replace(/`([^`]+)`/g, "$1")
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      // One hyphen per space: github-slugger keeps both when punctuation between them is dropped.
      .replace(/\s/g, "-")
  )
}

function extractToc(source: string): TocHeading[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n")
  const headings: TocHeading[] = []
  const seen = new Map<string, number>()
  let inFence = false
  let audience: TocHeading["audience"]
  let inFrontmatter = lines[0]?.trim() === "---"
  let i = inFrontmatter ? 1 : 0

  while (i < lines.length) {
    const line = lines[i] ?? ""
    if (inFrontmatter) {
      if (line.trim() === "---") inFrontmatter = false
      i += 1
      continue
    }
    if (/^```/.test(line)) {
      inFence = !inFence
      i += 1
      continue
    }
    if (!inFence) {
      const block = /^<(\/?)(Human|Agent)Only>/.exec(line)
      if (block) audience = block[1] ? undefined : block[2] === "Human" ? "human" : "agent"
      const m = /^(#{2,3})\s+(.+)$/.exec(line)
      if (m?.[1] && m[2]) {
        const level = m[1].length as 2 | 3
        const text = m[2]
          .replace(/`([^`]+)`/g, "$1")
          .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
          .trim()
        const base = slugifyHeading(text)
        const count = seen.get(base) ?? 0
        seen.set(base, count + 1)
        const id = count === 0 ? base : `${base}-${count}`
        headings.push({ id, text, level, audience })
      }
    }
    i += 1
  }
  return headings
}

interface MdastNode {
  readonly type: string
  readonly meta?: string | null
  data?: { hProperties?: Record<string, unknown> }
  readonly children?: readonly MdastNode[]
}

/**
 * Copies fenced code meta `title="src/app.ts"` onto `data-title` so
 * `MdxPre` renders the filename in `CodePanel`.
 */
function remarkCodeTitle() {
  const walk = (node: MdastNode): void => {
    if (node.type === "code" && typeof node.meta === "string") {
      const match = /title="([^"]+)"/.exec(node.meta)
      if (match?.[1]) {
        node.data ??= {}
        node.data.hProperties ??= {}
        node.data.hProperties["data-title"] = match[1]
      }
    }
    if (node.children) {
      for (const child of node.children) walk(child)
    }
  }
  return (tree: MdastNode) => {
    walk(tree)
  }
}

export function normalizeSlug(parts?: readonly string[]): string {
  if (!parts || parts.length === 0) return ""
  return parts.join("/")
}

export function findNavEntry(slug: string): {
  readonly item: DocNavItem
  readonly group: string
  readonly prev: DocNavItem | null
  readonly next: DocNavItem | null
} | null {
  const idx = FLAT_DOCS.findIndex((d) => d.slug === slug)
  if (idx === -1) return null
  const item = FLAT_DOCS[idx]!
  const group = DOCS_NAV.find((g) => g.items.some((i) => i.slug === slug))?.title ?? "Docs"
  return {
    item,
    group,
    prev: idx > 0 ? (FLAT_DOCS[idx - 1] ?? null) : null,
    next: idx < FLAT_DOCS.length - 1 ? (FLAT_DOCS[idx + 1] ?? null) : null,
  }
}

export async function compileDoc(slugParts?: readonly string[]): Promise<CompiledDoc | null> {
  const slug = normalizeSlug(slugParts)
  const nav = findNavEntry(slug)
  if (!nav) return null

  const file = slug === "" ? "index.mdx" : `${slug}.mdx`
  const filePath = join(DOCS_DIR, file)
  let source: string
  try {
    source = await readFile(filePath, "utf8")
  } catch {
    return null
  }

  const toc = extractToc(source)
  const { content, frontmatter } = await compileMDX<Partial<DocFrontmatter>>({
    source,
    components: mdxComponents,
    options: {
      parseFrontmatter: true,
      mdxOptions: {
        remarkPlugins: [remarkGfm, remarkCodeTitle],
        rehypePlugins: [rehypeSlug],
      },
    },
  })

  return {
    slug,
    href: nav.item.href,
    group: nav.group,
    frontmatter: {
      title: frontmatter.title ?? nav.item.title,
      seoTitle: frontmatter.seoTitle ?? frontmatter.title ?? nav.item.title,
      description: frontmatter.description ?? "",
    },
    content,
    toc,
    prev: nav.prev,
    next: nav.next,
  }
}
