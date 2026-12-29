/**
 * Curated category mapping for the Hyper component registry.
 * Used by `hyper list`, `hyper add` (interactive picker), and `hyper init`.
 */

export type ComponentCategory =
  | "Core"
  | "Auth & Security"
  | "Integrations"
  | "Protocols & API"
  | "Observability"
  | "Data & Caching"
  | "Resilience & Traffic"
  | "DX & Tooling"

export const CATEGORY_ORDER: readonly ComponentCategory[] = [
  "Core",
  "Auth & Security",
  "Integrations",
  "Protocols & API",
  "Observability",
  "Data & Caching",
  "Resilience & Traffic",
  "DX & Tooling",
]

const COMPONENT_CATEGORIES: Readonly<Record<string, ComponentCategory>> = {
  core: "Core",
  effect: "Core",
  env: "Core",

  "auth-jwt": "Auth & Security",
  "api-key": "Auth & Security",
  "basic-auth": "Auth & Security",
  cors: "Auth & Security",
  csp: "Auth & Security",
  "ip-filter": "Auth & Security",
  oauth: "Auth & Security",
  session: "Auth & Security",
  webhook: "Auth & Security",

  auth: "Integrations",
  "better-auth": "Integrations",
  clerk: "Integrations",
  supabase: "Integrations",
  neon: "Integrations",
  workos: "Integrations",
  billing: "Integrations",
  stripe: "Integrations",
  polar: "Integrations",
  sentry: "Integrations",
  evlog: "Integrations",
  posthog: "Integrations",
  flags: "Integrations",
  inngest: "Integrations",
  upstash: "Integrations",
  arcjet: "Integrations",

  openapi: "Protocols & API",
  "openapi-zod": "Protocols & API",
  "openapi-valibot": "Protocols & API",
  "openapi-arktype": "Protocols & API",
  mcp: "Protocols & API",
  "dev-mcp": "Protocols & API",
  "llms-txt": "Protocols & API",
  client: "Protocols & API",
  connect: "Protocols & API",
  react: "Integrations",
  "tanstack-query": "Integrations",
  trpc: "Protocols & API",
  subscribe: "Protocols & API",
  msgpack: "Protocols & API",

  log: "Observability",
  otel: "Observability",
  health: "Observability",
  timing: "Observability",
  "context-storage": "Observability",

  cache: "Data & Caching",
  etag: "Data & Caching",
  idempotency: "Data & Caching",
  static: "Data & Caching",

  "rate-limit": "Resilience & Traffic",
  "circuit-breaker": "Resilience & Traffic",
  compress: "Resilience & Traffic",
  proxy: "Resilience & Traffic",
  cron: "Resilience & Traffic",

  testing: "DX & Tooling",
  "agent-rules": "DX & Tooling",
}

export function categoryOf(name: string): ComponentCategory {
  return COMPONENT_CATEGORIES[name] ?? "DX & Tooling"
}

/** Curated popular add-ons offered during interactive `hyper init`. */
export const INIT_ADDON_PICKS: ReadonlyArray<{
  readonly name: string
  readonly hint: string
  readonly group: ComponentCategory
}> = [
  { name: "openapi", hint: "OpenAPI spec and docs at /docs", group: "Protocols & API" },
  { name: "mcp", hint: "Expose routes as MCP tools", group: "Protocols & API" },
  { name: "cors", hint: "Strict CORS headers middleware", group: "Auth & Security" },
  { name: "auth-jwt", hint: "JWT verification + .auth() route sugar", group: "Auth & Security" },
  { name: "rate-limit", hint: "Token-bucket rate limiting", group: "Resilience & Traffic" },
  { name: "health", hint: "Kubernetes /healthz, /livez, /readyz probes", group: "Observability" },
  { name: "log", hint: "Wide-event structured JSON logger", group: "Observability" },
  { name: "cache", hint: "SWR + ETag response caching", group: "Data & Caching" },
  { name: "compress", hint: "Content-negotiated gzip/brotli", group: "Resilience & Traffic" },
  { name: "client", hint: "Typed RPC client & codegen", group: "Protocols & API" },
  {
    name: "tanstack-query",
    hint: "TanStack Query v5 + <HyperQueryProvider>",
    group: "Integrations",
  },
  { name: "react", hint: "React 19 SSR, React Email & isomorphic client", group: "Integrations" },
  { name: "testing", hint: "fakeRequest, matchers, fuzz & memory stores", group: "DX & Tooling" },
  { name: "session", hint: "Signed-cookie sessions + CSRF guard", group: "Auth & Security" },
]
