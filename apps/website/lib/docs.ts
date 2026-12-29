import { readFile } from "node:fs/promises"
import { join } from "node:path"
import { compileMDX } from "next-mdx-remote/rsc"
import type { ReactElement } from "react"
import rehypeSlug from "rehype-slug"
import remarkGfm from "remark-gfm"
import { mdxComponents } from "@/components/mdx-components"
import type { HostingIconId } from "./hosting-icons"
import { packageId, packageTitle } from "./package-titles"

export interface DocNavItem {
  readonly slug: string
  readonly title: string
  readonly href: string
  readonly icon?: string
  readonly hostingIcon?: HostingIconId
  /** Set on package pages: the name used in imports and install commands. */
  readonly packageId?: string
}

export interface DocNavGroup {
  readonly title: string
  readonly collapsible?: boolean
  readonly defaultCollapsed?: boolean
  readonly overviewHref?: string
  readonly overviewLabel?: string
  readonly items: readonly DocNavItem[]
}

const PACKAGES = [
  "agent-rules",
  "api-key",
  "arcjet",
  "auth",
  "auth-jwt",
  "basic-auth",
  "better-auth",
  "billing",
  "cache",
  "circuit-breaker",
  "clerk",
  "cli",
  "client",
  "compress",
  "connect",
  "context-storage",
  "cors",
  "create-hyper",
  "cron",
  "csp",
  "dev-mcp",
  "effect",
  "env",
  "etag",
  "evlog",
  "flags",
  "health",
  "idempotency",
  "inngest",
  "ip-filter",
  "llms-txt",
  "log",
  "mcp",
  "msgpack",
  "neon",
  "oauth",
  "openapi",
  "openapi-arktype",
  "openapi-valibot",
  "openapi-zod",
  "otel",
  "polar",
  "posthog",
  "proxy",
  "rate-limit",
  "react",
  "sentry",
  "session",
  "static",
  "stripe",
  "subscribe",
  "supabase",
  "tanstack-query",
  "testing",
  "timing",
  "trpc",
  "upstash",
  "webhook",
  "workos",
] as const

function packageItem(name: string): DocNavItem {
  return {
    slug: `packages/${name}`,
    title: packageTitle(name),
    href: `/docs/packages/${name}`,
    icon: name,
    packageId: packageId(name),
  }
}

/** Core first, then alphabetical by display name. */
const PACKAGE_ITEMS: readonly DocNavItem[] = [
  packageItem("core"),
  ...PACKAGES.map(packageItem).sort((a, b) => a.title.localeCompare(b.title, "en")),
]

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
    title: "Hosting",
    items: [
      { slug: "hosting", title: "Overview", href: "/docs/hosting" },
      {
        slug: "hosting/cloudflare",
        title: "Cloudflare Workers",
        href: "/docs/hosting/cloudflare",
        hostingIcon: "cloudflare",
      },
      {
        slug: "hosting/fly",
        title: "Fly.io",
        href: "/docs/hosting/fly",
        hostingIcon: "fly",
      },
      {
        slug: "hosting/railway",
        title: "Railway",
        href: "/docs/hosting/railway",
        hostingIcon: "railway",
      },
      {
        slug: "hosting/render",
        title: "Render",
        href: "/docs/hosting/render",
        hostingIcon: "render",
      },
      {
        slug: "hosting/unkey",
        title: "Unkey",
        href: "/docs/hosting/unkey",
        hostingIcon: "unkey",
      },
      {
        slug: "hosting/vercel",
        title: "Vercel",
        href: "/docs/hosting/vercel",
        hostingIcon: "vercel",
      },
      {
        slug: "hosting/docker",
        title: "Docker & VPS",
        href: "/docs/hosting/docker",
        hostingIcon: "docker",
      },
    ],
  },
  {
    title: "Ecosystem",
    items: [
      { slug: "client", title: "Typed Client", href: "/docs/client" },
      { slug: "react", title: "React & Fullstack", href: "/docs/react" },
      { slug: "openapi", title: "OpenAPI", href: "/docs/openapi" },
      { slug: "mcp", title: "MCP", href: "/docs/mcp" },
      { slug: "auth", title: "Auth & Sessions", href: "/docs/auth" },
      { slug: "databases", title: "Databases", href: "/docs/databases" },
      { slug: "registry", title: "Registry", href: "/docs/registry" },
    ],
  },
  {
    title: "Integrations",
    items: [
      { slug: "integrations", title: "Overview", href: "/docs/integrations" },
      {
        slug: "integrations/auth-providers",
        title: "Auth Providers",
        href: "/docs/integrations/auth-providers",
      },
      { slug: "integrations/billing", title: "Billing", href: "/docs/integrations/billing" },
      { slug: "integrations/webhooks", title: "Webhooks", href: "/docs/integrations/webhooks" },
    ],
  },
  {
    title: "Packages",
    collapsible: true,
    defaultCollapsed: false,
    overviewHref: "/docs/packages",
    overviewLabel: "All packages",
    items: PACKAGE_ITEMS,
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
  readonly packageId?: string
  readonly frontmatter: DocFrontmatter
  readonly content: ReactElement
  readonly toc: readonly TocHeading[]
  readonly hasAudienceBlocks: boolean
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

function extractToc(source: string): {
  readonly toc: TocHeading[]
  readonly hasAudienceBlocks: boolean
} {
  const lines = source.replace(/\r\n?/g, "\n").split("\n")
  const headings: TocHeading[] = []
  const seen = new Map<string, number>()
  let inFence = false
  let audience: TocHeading["audience"]
  let hasAudienceBlocks = false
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
      if (block) {
        hasAudienceBlocks = true
        audience = block[1] ? undefined : block[2] === "Human" ? "human" : "agent"
      }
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
  return { toc: headings, hasAudienceBlocks }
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

  const { toc, hasAudienceBlocks } = extractToc(source)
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
    packageId: nav.item.packageId,
    frontmatter: {
      title: nav.item.packageId ? nav.item.title : (frontmatter.title ?? nav.item.title),
      seoTitle: frontmatter.seoTitle ?? frontmatter.title ?? nav.item.title,
      description: frontmatter.description ?? "",
    },
    content,
    toc,
    hasAudienceBlocks,
    prev: nav.prev,
    next: nav.next,
  }
}
