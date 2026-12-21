import { ArrowUpRight } from "lucide-react"
import Link from "next/link"
import { type IndexEntry, loadManifests } from "@/lib/manifests"

const featured = [
  {
    name: "auth-jwt",
    label: "JWT auth",
    category: "Security",
    summary: "Verify bearer tokens and check roles.",
    path: "M4 19L13 10V6L17 2H22L26 6V11L22 15H17L14 18H10V22H8V25H4ZM20 7L21 8",
  },
  {
    name: "session",
    label: "Sessions",
    category: "Security",
    summary: "Manage sessions with signed cookies.",
    path: "M3 21V7H21V21ZM7 3H25V17M7 14H10L12 11L15 17L17 14",
  },
  {
    name: "rate-limit",
    label: "Rate limiting",
    category: "Security",
    summary: "Limit requests with token buckets.",
    path: "M5 22L2 18V12L6 6L12 4H17L21 6M25 12V18L22 22H5M12 17L24 5M7 13H9M12 9L13 10",
  },
  {
    name: "cors",
    label: "CORS",
    category: "Security",
    summary: "Allow requests from trusted origins.",
    path: "M3 11V8L9 3H19L25 8V11M3 17V20L9 25H19L25 20V17M11 4L8 10M17 24L20 18M3 14H24M20 10L24 14L20 18",
  },
  {
    name: "cache",
    label: "Caching",
    category: "Performance",
    summary: "Serve cached responses while they refresh.",
    path: "M3 9L14 3L25 9L14 15ZM3 14L14 20L25 14M3 19L14 25L25 19",
  },
  {
    name: "compress",
    label: "Compression",
    category: "Performance",
    summary: "Compress responses with Zstd, Brotli or gzip.",
    path: "M3 3L11 11M4 11H11V4M25 25L17 17M24 17H17V24M4 22L22 4",
  },
  {
    name: "idempotency",
    label: "Idempotency",
    category: "API",
    summary: "Prevent duplicate writes on retries.",
    path: "M3 13V10L7 6H22M19 3L23 6L19 9M25 15V18L21 22H6M9 25L5 22L9 19M10 14L13 17L18 11",
  },
  {
    name: "csp",
    label: "Security headers",
    category: "Security",
    summary: "Set content and cross-origin policies.",
    path: "M14 2L24 6V15L21 20L14 26L7 20L4 15V6ZM16 7L11 14H17L12 21",
  },
  {
    name: "client",
    label: "Typed client",
    category: "API",
    summary: "Generate a typed client from your routes.",
    path: "M3 5H25V23H3ZM8 10L12 14L8 18M15 18H20",
  },
  {
    name: "openapi",
    label: "OpenAPI",
    category: "API",
    summary: "Generate an OpenAPI 3.1 spec and Swagger UI.",
    path: "M4 3H18L24 9V25H4ZM17 3V10H24M11 13L8 16L11 19M17 13L20 16L17 19",
  },
  {
    name: "subscribe",
    label: "Subscriptions",
    category: "API",
    summary: "Stream updates over SSE, MCP or tRPC.",
    path: "M7 5L2 10V18L7 23M21 5L26 10V18L21 23M10 9L7 12V16L10 19M18 9L21 12V16L18 19M12 14L14 12L16 14L14 16Z",
  },
  {
    name: "testing",
    label: "Testing",
    category: "Tools",
    summary: "Test routes without starting a server.",
    path: "M9 3H19M11 3V11L4 22L6 25H22L24 22L17 11V3M9 15H19M12 19L14 21L18 17",
  },
  {
    name: "log",
    label: "Logging",
    category: "Tools",
    summary: "Capture one structured log per request.",
    path: "M4 4H24V20L20 24H4ZM8 9H10M14 9H20M8 14H10M14 14H20M8 19H10M14 19H17",
  },
  {
    name: "otel",
    label: "OpenTelemetry",
    category: "Tools",
    summary: "Trace requests and measure latency.",
    path: "M2 15H7L11 4L15 24L19 11L21 15H26M3 9H5M22 21H24",
  },
  {
    name: "mcp",
    label: "MCP",
    category: "AI",
    summary: "Expose API routes as tools for agents.",
    path: "M9 3V9M19 3V9M5 9H23V14L18 19H10L5 14ZM14 19V25M11 13H17",
  },
  {
    name: "agent-rules",
    label: "Agent rules",
    category: "AI",
    summary: "Teach coding agents how to use Hyper.",
    path: "M12 3L15 11L23 14L15 17L12 25L9 17L2 14L9 11ZM22 2V8M19 5H25M22 21V25M20 23H24",
  },
] as const

const modules = [
  ...featured,
  {
    name: "core",
    label: "Core",
    category: "API",
    summary: "Build and serve API routes on Bun.",
    path: "M14 2L25 8V20L14 26L3 20V8ZM3 8L14 14L25 8M14 14V26M9 5L20 11",
  },
  {
    name: "dev-mcp",
    label: "MCP dev server",
    category: "AI",
    summary: "Let agents inspect and replay local requests.",
    path: "M3 4H25V21H3ZM9 25H19M8 9L12 12L8 15M16 15H20",
  },
  {
    name: "msgpack",
    label: "MessagePack",
    category: "Performance",
    summary: "Send and receive compact binary data.",
    path: "M3 4H12V13H3ZM16 4H25V13H16ZM3 17H12V25H3ZM16 17H19V20H16ZM22 22H25V25H22Z",
  },
  {
    name: "trpc",
    label: "tRPC",
    category: "API",
    summary: "Connect Hyper routes and tRPC routers.",
    path: "M3 4H10V11H3ZM18 17H25V24H18ZM10 8H20V13M17 10L20 13L23 10M18 21H8V16M5 19L8 16L11 19",
  },
  ...["ArkType", "Valibot", "Zod"].map((library) => ({
    name: `openapi-${library.toLowerCase()}`,
    label: `OpenAPI · ${library}`,
    category: "API",
    summary: `Convert ${library} schemas to OpenAPI.`,
    path: "M4 3H18L24 9V25H4ZM17 3V10H24M9 17L12 20L19 13",
  })),
]

export function moduleInfo(entry: Pick<IndexEntry, "name" | "title" | "description">) {
  return (
    modules.find((item) => item.name === entry.name) ?? {
      name: entry.name,
      label: entry.title ?? entry.name,
      summary: entry.description,
      category: "Tools",
      path: "M14 2L25 8V20L14 26L3 20V8ZM3 8L14 14L25 8M14 14V26",
    }
  )
}

function ModuleIcon({ path }: { readonly path: string }) {
  return (
    <svg
      viewBox="0 0 28 28"
      aria-hidden="true"
      className="module-icon"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="square"
    >
      <g transform="matrix(1 0 -0.14 1 2 0)">
        <path d={path} />
        <path className="module-pulse" d={path} pathLength="100" />
      </g>
      <path
        className="module-sparks"
        d="M-6 11H0L-2 14H3M-2 20H2M24 5L29 0M27 10H32"
        strokeWidth="1.25"
      />
    </svg>
  )
}

export function ModuleCard({
  name,
  label,
  path,
  summary,
}: {
  readonly name: string
  readonly label: string
  readonly path: string
  readonly summary?: string
}) {
  return (
    <Link
      href={`/c/${name}`}
      className="module-link group flex flex-col gap-5 bg-black p-4 text-sm text-zinc-200 transition-colors hover:bg-surface focus-visible:bg-surface sm:gap-7 sm:p-6 lg:gap-8 lg:p-8 lg:text-base"
    >
      <span className="flex items-center justify-between">
        <ModuleIcon path={path} />
        <ArrowUpRight className="link-arrow size-4 text-zinc-500 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-visible:opacity-100" />
      </span>
      <span>
        {label}
        {summary && (
          <span className="mt-1.5 block text-sm leading-relaxed text-zinc-400">{summary}</span>
        )}
      </span>
    </Link>
  )
}

export async function ModuleGrid() {
  const { byName } = await loadManifests()

  return (
    <section id="modules" className="wide-shell scroll-mt-24">
      <div className="home-heading">
        <h2>Batteries included.</h2>
        <Link
          href="/registry"
          className="group inline-flex items-center gap-1 py-1 text-sm text-zinc-400 transition-colors hover:text-white"
        >
          Browse registry <ArrowUpRight className="link-arrow size-3.5" />
        </Link>
      </div>
      <div className="grid grid-cols-2 gap-px bg-white/6 md:grid-cols-4">
        {featured
          .filter(({ name }) => byName.has(name))
          .map(({ name, label, path }) => (
            <ModuleCard key={name} name={name} label={label} path={path} />
          ))}
      </div>
    </section>
  )
}
