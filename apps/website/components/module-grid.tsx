import { ArrowUpRight } from "lucide-react"
import Link from "next/link"
import { loadManifests } from "@/lib/manifests"
import { MetallicButton } from "./metallic-button"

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
    summary: "Limit requests per client in fixed windows.",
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
    summary: "Generate an OpenAPI 3.1 spec and Scalar API Reference.",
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
  {
    name: "cli",
    label: "CLI",
    category: "Tools",
    summary: "Run dev servers, inspect routes, and compile AOT binaries.",
    path: "M3 5H25V23H3ZM7 10L11 14L7 18M13 18H20",
  },
  {
    name: "create-hyper",
    label: "create-hyper",
    category: "Tools",
    summary: "Scaffold a new Hyper project in one command.",
    path: "M15 2L5 15H13L11 26L23 12H15Z",
  },
  {
    name: "api-key",
    label: "API keys",
    category: "Security",
    summary: "Authenticate API keys and bearer tokens in constant time.",
    path: "M3 6H25V22H3ZM7 11H12V17H7ZM12 14H21M18 14V17M21 14V16",
  },
  {
    name: "basic-auth",
    label: "Basic auth",
    category: "Security",
    summary: "Protect endpoints with constant-time HTTP Basic auth.",
    path: "M9 12V7L12 4H16L19 7V12M5 12H23V24H5ZM14 16V20M12 16H16",
  },
  {
    name: "circuit-breaker",
    label: "Circuit breaker",
    category: "Performance",
    summary: "Fail fast and isolate unhealthy upstream routes.",
    path: "M2 15H8L10 13L12 15L10 17L8 15M11 14L19 7M18 15L20 13L22 15L20 17L18 15M22 15H26M14 3V6M14 21V24",
  },
  {
    name: "context-storage",
    label: "Context storage",
    category: "Tools",
    summary: "Access request context and UUIDv7 request IDs anywhere.",
    path: "M3 4H25V24H3ZM8 9H20V19H8ZM12 14H16M14 12V16M3 4L8 9M25 4L20 9M3 24L8 19M25 24L20 19",
  },
  {
    name: "cron",
    label: "Cron jobs",
    category: "Tools",
    summary: "Run scheduled tasks with bitmask matching and overlap guards.",
    path: "M9 3H19L25 9V19L19 25H9L3 19V9ZM14 7V14L19 17M14 23V25M23 14H25M3 14H5",
  },
  {
    name: "effect",
    label: "Effect",
    category: "API",
    summary: "Run Effect handlers, Layers, typed errors, and Effect Schema natively.",
    path: "M4 8L14 3L24 8L14 13ZM4 14L14 19L24 14M4 20L14 25L24 20M14 13V25",
  },
  {
    name: "etag",
    label: "ETag",
    category: "Performance",
    summary: "Generate xxHash3 ETags and serve 304 Not Modified.",
    path: "M4 4H14L25 15L15 25L4 14ZM9 9H11V11H9ZM13 15L17 11M15 18L19 14",
  },
  {
    name: "health",
    label: "Health checks",
    category: "Tools",
    summary: "Expose /healthz, /livez, and /readyz probes with drain mode.",
    path: "M6 4H22L25 7V21L22 24H6L3 21V7ZM6 15H10L12 10L15 20L18 13L20 15H22",
  },
  {
    name: "ip-filter",
    label: "IP filter",
    category: "Security",
    summary: "Enforce pre-compiled IPv4 and IPv6 CIDR allow/deny lists.",
    path: "M3 5H25L17 14V23L11 20V14ZM7 2H11M17 2H21",
  },
  {
    name: "llms-txt",
    label: "llms.txt",
    category: "AI",
    summary: "Pre-render /llms.txt and /llms-full.txt from your routes.",
    path: "M4 3H18L24 9V25H4ZM17 3V10H24M11 12L12 15L15 16L12 17L11 20L10 17L7 16L10 15ZM17 15H21M17 19H21",
  },
  {
    name: "proxy",
    label: "Reverse proxy",
    category: "API",
    summary: "Stream HTTP requests to upstream services with zero buffering.",
    path: "M2 14H10L16 8H24M21 5L25 8L21 11M10 14L16 20H24M21 17L25 20L21 23M10 9V19",
  },
  {
    name: "static",
    label: "Static files",
    category: "Performance",
    summary: "Serve files and SPAs via Bun.file() with Range and 304 support.",
    path: "M3 6H11L14 9H25V23H3ZM7 14H17M7 18H13M20 14V19",
  },
  {
    name: "timing",
    label: "Server-Timing",
    category: "Performance",
    summary: "Report sub-microsecond spans via Server-Timing headers.",
    path: "M11 2H17M14 2V5M21 7L24 4M9 5H19L24 10V19L19 24H9L4 19V10ZM14 15L19 10M14 15H10",
  },
  {
    name: "webhook",
    label: "Webhooks",
    category: "Security",
    summary: "Verify Stripe, GitHub, Slack, and Svix HMAC signatures.",
    path: "M14 3L17 6L14 9L11 6ZM6 18L9 21L6 24L3 21ZM22 18L25 21L22 24L19 21ZM12 8L7 18M16 8L21 18M9 21H19",
  },
  ...["ArkType", "Valibot", "Zod"].map((library) => ({
    name: `openapi-${library.toLowerCase()}`,
    label: `OpenAPI · ${library}`,
    category: "API",
    summary: `Convert ${library} schemas to OpenAPI.`,
    path: "M4 3H18L24 9V25H4ZM17 3V10H24M9 17L12 20L19 13",
  })),
]

export const PACKAGES_CATALOG = modules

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
      href={`/docs/packages/${name}`}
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
          href="/docs/packages"
          className="group inline-flex items-center gap-1 py-1 text-sm text-zinc-400 transition-colors hover:text-white"
        >
          Browse packages <ArrowUpRight className="link-arrow size-3.5" />
        </Link>
      </div>
      <div className="grid grid-cols-2 gap-px bg-white/6 md:grid-cols-4">
        {featured
          .filter(({ name }) => byName.has(name))
          .map(({ name, label, path }) => (
            <ModuleCard key={name} name={name} label={label} path={path} />
          ))}
      </div>
      <div className="mt-8 flex justify-center">
        <MetallicButton
          href="/docs/packages"
          variant="primary"
          className="h-10 px-6 font-mono text-xs tracking-[0.04em]"
        >
          Explore all {PACKAGES_CATALOG.length} packages
        </MetallicButton>
      </div>
    </section>
  )
}
