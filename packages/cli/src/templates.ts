/**
 * Built-in scaffolding templates.
 *
 * After `hyper init`, the CLI installs each template's components from the
 * registry into `<baseDir>/<component>/`. Templates therefore have NO
 * `@usehyper/*` runtime deps — imports use `@hyper/*` and resolve via
 * tsconfig paths.
 */

export interface Template {
  readonly name: string
  readonly label: string
  readonly description: string
  /** Files emitted by `hyper init`. Paths are relative to the project root. */
  readonly files: Readonly<Record<string, string>>
  /** Components installed via `hyper add` after the files are written. */
  readonly components: readonly string[]
  /**
   * Peer deps that should land in `package.json` immediately.
   */
  readonly extraPeerDeps?: Readonly<Record<string, string>>
}

const MINIMAL_APP = `import { Hyper, ok } from "@hyper/core"

export default new Hyper()
  .get("/health", () => ok({ ok: true }))
  .get("/hello/:name", ({ params }) => ok({ hello: params.name }))
`

const MINIMAL_TSCONFIG = `{
  "compilerOptions": {
    "target": "ES2024",
    "lib": ["ES2024", "DOM", "DOM.Iterable"],
    "module": "preserve",
    "moduleResolution": "bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "verbatimModuleSyntax": true,
    "allowImportingTsExtensions": true,
    "noEmit": true,
    "skipLibCheck": true,
    "types": ["@types/bun"],
    "paths": {
      "@hyper/*": ["./src/hyper/*", "./src/hyper/*/index.ts"]
    }
  },
  "include": ["src/**/*.ts", "test/**/*.ts"]
}
`

/**
 * Template `package.json`. `__HYPER_CLI_VERSION__` is replaced by `init` with
 * the version of the running CLI so freshly-scaffolded projects pin against
 * the same release that scaffolded them.
 */
const MINIMAL_PKG = `{
  "name": "my-hyper-app",
  "type": "module",
  "private": true,
  "scripts": {
    "dev": "bun --hot --check src/app.ts",
    "start": "bun src/app.ts",
    "build": "hyper build src/app.ts",
    "test": "bun test",
    "typecheck": "bun check",
    "lint": "bun lint --no-script"
  },
  "devDependencies": {
    "@types/bun": "^1.5.0",
    "@usehyper/cli": "^__HYPER_CLI_VERSION__"
  }
}
`

const API_APP = `import { Hyper, ok, route } from "@hyper/core"
import { log } from "@hyper/log"

const status = route.get("/health").handle(() => ok({ ok: true }))
const listUsers = route.get("/users").handle(() => ok([{ id: "u1", name: "Ada" }]))
const getUser = route
  .get("/users/:id")
  .handle(({ params }) => ok({ id: params.id, name: "Ada" }))

export default new Hyper()
  .use(log({ service: "my-hyper-app" }))
  .use([status, listUsers, getUser])
`

const AI_APP = `import { Hyper, ok, route } from "@hyper/core"
import { log } from "@hyper/log"
import { openapiHandlers } from "@hyper/openapi"

const status = route.get("/health").handle(() => ok({ ok: true }))

const listNotes = route
  .get("/notes")
  .meta({
    name: "listNotes",
    summary: "List all notes",
    mcp: { description: "List all stored notes" },
  })
  .handle(() => ok([{ id: "n1", title: "Welcome to Hyper" }]))

const getNote = route
  .get("/notes/:id")
  .meta({
    name: "getNote",
    summary: "Get a note by ID",
    mcp: { description: "Fetch a single note by its ID" },
  })
  .handle(({ params }) => ok({ id: params.id, title: "Welcome to Hyper" }))

const api = new Hyper().use([status, listNotes, getNote])

const oa = openapiHandlers(api.build(), { title: "my-hyper-app", version: "0.1.0" })

// Plugins go on the app you export: hooks on a mounted sub-app don't run.
export default new Hyper()
  .use(log({ service: "my-hyper-app" }))
  .use(api)
  .get("/openapi.json", ({ req }) => oa.spec(req))
  .get("/docs", ({ req }) => oa.docs(req))
`

const PRODUCTION_APP = `import { Hyper, ok, route } from "@hyper/core"
import { cors } from "@hyper/cors"
import { health } from "@hyper/health"
import { log } from "@hyper/log"
import { openapiHandlers } from "@hyper/openapi"
import { rateLimit } from "@hyper/rate-limit"

const status = route.get("/health").handle(() => ok({ ok: true }))

const listItems = route
  .get("/items")
  .meta({ name: "listItems", summary: "List items", tags: ["items"] })
  .handle(() => ok([{ id: "item_1", name: "Hyper" }]))

const getItem = route
  .get("/items/:id")
  .meta({ name: "getItem", summary: "Get item by ID", tags: ["items"] })
  .handle(({ params }) => ok({ id: params.id, name: "Hyper" }))

const api = new Hyper()
  .use(rateLimit({ window: "1m", limit: 120 }))
  .use([status, listItems, getItem])

const oa = openapiHandlers(api.build(), { title: "my-hyper-app", version: "0.1.0" })

// Plugins go on the app you export: hooks on a mounted sub-app don't run.
export default new Hyper()
  .use(log({ service: "my-hyper-app" }))
  .use(cors({ origin: ["http://localhost:3000", "http://localhost:5173"] }))
  .use(health())
  .use(api)
  .get("/openapi.json", ({ req }) => oa.spec(req))
  .get("/docs", ({ req }) => oa.docs(req))
`

const HEALTH_TEST = `import { describe, expect, test } from "bun:test"
import app from "../src/app.ts"

describe("app", () => {
  test("GET /health returns ok", async () => {
    const res = await app.fetch(new Request("http://localhost/health"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })
  })
})
`

const GITIGNORE = `node_modules/
dist/
.env
.env.local
.env.*.local
*.log
`

const README = `# my-hyper-app

A Hyper app. The framework source lives under \`src/hyper/<component>/\` —
managed by the \`hyper\` CLI.

## Develop

\`\`\`bash
bun install
bun run dev
\`\`\`

## Manage components

The \`hyper\` CLI is a devDependency. Run it via \`bunx\` or \`bun run\`:

\`\`\`bash
bunx hyper list            # browse the registry
bunx hyper add             # interactive component picker
bunx hyper add cors        # add a component directly
bunx hyper diff            # inspect drift on installed components
bunx hyper update          # pull the latest registry versions
bunx hyper doctor          # verify project health
\`\`\`
`

export const TEMPLATES: Record<string, Template> = {
  minimal: {
    name: "minimal",
    label: "Minimal",
    description: "Core runtime only — /health + /hello/:name",
    files: {
      "src/app.ts": MINIMAL_APP,
      "tsconfig.json": MINIMAL_TSCONFIG,
      "package.json": MINIMAL_PKG,
      "test/app.test.ts": HEALTH_TEST,
      ".gitignore": GITIGNORE,
      "README.md": README,
    },
    components: ["core"],
  },
  api: {
    name: "api",
    label: "API",
    description: "Core + structured JSON logging (wide events)",
    files: {
      "src/app.ts": API_APP,
      "tsconfig.json": MINIMAL_TSCONFIG,
      "package.json": MINIMAL_PKG,
      "test/app.test.ts": HEALTH_TEST,
      ".gitignore": GITIGNORE,
      "README.md": README,
    },
    components: ["core", "log"],
  },
  ai: {
    name: "ai",
    label: "AI-Native (MCP + OpenAPI)",
    description: "OpenAPI 3.1 + Scalar /docs + MCP tool annotations",
    files: {
      "src/app.ts": AI_APP,
      "tsconfig.json": MINIMAL_TSCONFIG,
      "package.json": MINIMAL_PKG,
      "test/app.test.ts": HEALTH_TEST,
      ".gitignore": GITIGNORE,
      "README.md": README,
    },
    components: ["core", "log", "openapi", "mcp"],
  },
  production: {
    name: "production",
    label: "Production API",
    description: "Logging, strict CORS, rate limiting, /healthz probes, Scalar /docs",
    files: {
      "src/app.ts": PRODUCTION_APP,
      "tsconfig.json": MINIMAL_TSCONFIG,
      "package.json": MINIMAL_PKG,
      "test/app.test.ts": HEALTH_TEST,
      ".gitignore": GITIGNORE,
      "README.md": README,
    },
    components: ["core", "log", "cors", "rate-limit", "health", "openapi"],
  },
}
