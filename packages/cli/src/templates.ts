/**
 * Built-in scaffolding templates.
 *
 * After `hyper init`, the CLI installs each template's components from the
 * registry into `<baseDir>/<component>/`. Templates therefore have NO
 * `@usehyper/*` runtime deps — imports use `@hyper/*` and resolve via
 * tsconfig paths.
 */

import type { HyperRuntime } from "./config/types.ts"

export interface Template {
  readonly name: string
  readonly label: string
  readonly description: string
  /** Runtimes supported by this template. Defaults to all runtimes when omitted. */
  readonly runtimes?: readonly HyperRuntime[]
  /** Files emitted by `hyper init`. Paths are relative to the project root. */
  readonly files: Readonly<Record<string, string>>
  /** Components installed via `hyper add` after the files are written. */
  readonly components: readonly string[]
  /**
   * Peer deps that should land in `package.json` immediately.
   */
  readonly extraPeerDeps?: Readonly<Record<string, string>>
}

export interface RuntimeChoice {
  readonly value: HyperRuntime
  readonly label: string
  readonly hint: string
}

export const RUNTIME_CHOICES: readonly RuntimeChoice[] = [
  { value: "bun", label: "Bun", hint: "Native Bun.serve + AOT binary (default)" },
  {
    value: "cloudflare",
    label: "Cloudflare Workers",
    hint: "Pure Web Standards, zero nodejs_compat, wrangler.jsonc",
  },
  { value: "node", label: "Node.js", hint: "Lazy node:http server (Node 22+)" },
] as const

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
import { invoke } from "@hyper/core"
import app from "../src/app.ts"

describe("app", () => {
  test("GET /health returns ok", async () => {
    const res = await invoke(app, { method: "GET", path: "/health" })
    expect(res.status).toBe(200)
    expect(res.data).toEqual({ ok: true })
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

const REACT_APP = `import { Hyper, created, notFound, ok } from "@hyper/core"
import * as v from "valibot"
import index from "./web/index.html"

interface Todo {
  id: string
  title: string
  done: boolean
}

const todos: Todo[] = [
  { id: "1", title: "Try Bun 1.5 HMR with .page()", done: true },
  { id: "2", title: "Build your first typed Hyper endpoint", done: false },
]

const CreateTodo = v.object({ title: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(200)) })
const UpdateTodo = v.object({ done: v.boolean() })
const TodoNotFound = v.object({ code: v.literal("TODO_NOT_FOUND"), id: v.string() })

const app = new Hyper()
  .get("/health", () => ok({ ok: true as const }))
  .get("/api/todos", () => ok(todos.map((t) => ({ ...t }))))
  .post("/api/todos", { body: CreateTodo }, ({ body }) => {
    const todo: Todo = { id: crypto.randomUUID(), title: body.title, done: false }
    todos.push(todo)
    return created(todo)
  })
  .patch(
    "/api/todos/:id",
    { body: UpdateTodo, throws: { 404: TodoNotFound } },
    ({ params, body }) => {
      const todo = todos.find((t) => t.id === params.id)
      if (!todo) return notFound({ code: "TODO_NOT_FOUND" as const, id: params.id })
      todo.done = body.done
      return ok({ ...todo })
    },
  )
  .delete("/api/todos/:id", ({ params }) => {
    const idx = todos.findIndex((t) => t.id === params.id)
    if (idx >= 0) todos.splice(idx, 1)
    return ok({ deleted: params.id })
  })
  // Keep unmatched /api/* requests returning JSON 404 instead of falling through to the SPA shell.
  .all("/api/*", () => notFound())
  .page("/*", index)

export type App = typeof app
export default app
`

const REACT_HYPER_CLIENT = `import { createHyperQueryContext } from "@hyper/tanstack-query/react"
import type { App } from "../app.ts"

export const { HyperQueryProvider, useHyper, useHyperClient } = createHyperQueryContext<App>()
`

const REACT_INDEX_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>my-hyper-app</title>
    <link rel="stylesheet" href="./styles.css" />
  </head>
  <body class="min-h-screen bg-zinc-950 text-zinc-100 antialiased">
    <div id="root"></div>
    <script type="module" src="./main.tsx"></script>
  </body>
</html>
`

const REACT_STYLES_CSS = `@import "tailwindcss";
`

const REACT_MAIN_TSX = `import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { App } from "./App.tsx"
import { HyperQueryProvider } from "./hyper.ts"

const root = document.getElementById("root")
if (!root) throw new Error("Missing #root element")

createRoot(root).render(
  <StrictMode>
    <HyperQueryProvider>
      <App />
    </HyperQueryProvider>
  </StrictMode>,
)
`

const REACT_APP_TSX = `import { useMutation, useQuery } from "@tanstack/react-query"
import { type FormEvent, useState } from "react"
import { useHyper } from "./hyper.ts"

export function App() {
  const hyper = useHyper()
  const [title, setTitle] = useState("")

  const { data: todos = [], isPending } = useQuery(hyper.query("/api/todos"))

  const createTodo = useMutation(
    hyper.mutation("POST", "/api/todos", {
      invalidate: ["/api/todos"],
      onSuccess: () => setTitle(""),
    }),
  )

  const toggleTodo = useMutation(
    hyper.mutation("PATCH", "/api/todos/:id", {
      invalidate: ["/api/todos"],
    }),
  )

  const deleteTodo = useMutation(
    hyper.mutation("DELETE", "/api/todos/:id", {
      invalidate: ["/api/todos"],
    }),
  )

  function onSubmit(event: FormEvent) {
    event.preventDefault()
    const trimmed = title.trim()
    if (!trimmed) return
    createTodo.mutate({ body: { title: trimmed } })
  }

  return (
    <main className="mx-auto max-w-xl px-6 py-16">
      <h1 className="text-3xl font-semibold tracking-tight">Hyper + React</h1>
      <p className="mt-2 text-sm text-zinc-400">
        End-to-end typed API with Bun 1.5 HMR and TanStack Query v5.
      </p>

      <form onSubmit={onSubmit} className="mt-8 flex gap-2">
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add a task..."
          className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-3 py-2 text-sm outline-none focus:border-zinc-500"
        />
        <button
          type="submit"
          disabled={createTodo.isPending}
          className="rounded-lg bg-zinc-100 px-4 py-2 text-sm font-medium text-zinc-950 hover:bg-white disabled:opacity-50"
        >
          Add
        </button>
      </form>

      <ul className="mt-6 divide-y divide-zinc-800 rounded-lg border border-zinc-800 bg-zinc-900/50">
        {isPending ? (
          <li className="px-4 py-3 text-sm text-zinc-400">Loading...</li>
        ) : (
          todos.map((todo) => (
            <li key={todo.id} className="flex items-center justify-between gap-3 px-4 py-3">
              <label className="flex cursor-pointer items-center gap-3 text-sm">
                <input
                  type="checkbox"
                  checked={todo.done}
                  onChange={() =>
                    toggleTodo.mutate({ params: { id: todo.id }, body: { done: !todo.done } })
                  }
                />
                <span className={todo.done ? "text-zinc-500 line-through" : ""}>{todo.title}</span>
              </label>
              <button
                type="button"
                onClick={() => deleteTodo.mutate({ params: { id: todo.id } })}
                className="text-xs text-zinc-500 hover:text-red-400"
              >
                Delete
              </button>
            </li>
          ))
        )}
      </ul>
    </main>
  )
}
`

const REACT_BUNFIG = `[serve.static]
plugins = ["bun-plugin-tailwind"]
`

const REACT_TSCONFIG = `{
  "compilerOptions": {
    "target": "ES2024",
    "lib": ["ES2024", "DOM", "DOM.Iterable"],
    "jsx": "react-jsx",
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
  "include": ["src/**/*.ts", "src/**/*.tsx", "test/**/*.ts"]
}
`

const REACT_PKG = `{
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
  "dependencies": {
    "@tanstack/react-query": "^5.109.0",
    "react": "^19.3.1",
    "react-dom": "^19.3.1",
    "valibot": "^1.1.0"
  },
  "devDependencies": {
    "@types/bun": "^1.5.0",
    "@types/react": "^19.3.4",
    "@types/react-dom": "^19.3.0",
    "@usehyper/cli": "^__HYPER_CLI_VERSION__",
    "bun-plugin-tailwind": "^0.1.2",
    "tailwindcss": "^4.1.0"
  }
}
`

const REACT_TEST = `import { describe, expect, test } from "bun:test"
import { invoke } from "@hyper/core"
import app from "../src/app.ts"

describe("app", () => {
  test("GET /health returns ok", async () => {
    const res = await invoke(app, { method: "GET", path: "/health" })
    expect(res.status).toBe(200)
    expect(res.data).toEqual({ ok: true })
  })

  test("GET /api/todos lists initial items", async () => {
    const res = await invoke(app, { method: "GET", path: "/api/todos" })
    expect(res.status).toBe(200)
    expect(Array.isArray(res.data)).toBe(true)
  })
})
`

export const TEMPLATES: Record<string, Template> = {
  minimal: {
    name: "minimal",
    label: "Minimal",
    description: "Just the core",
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
    description: "Structured logging",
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
    label: "AI-native",
    description: "OpenAPI docs and MCP tools",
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
    label: "Production",
    description: "Logging, CORS, rate limits, health checks, docs",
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
  react: {
    name: "react",
    label: "React Fullstack",
    description: "React 19, TanStack Query v5, Tailwind v4, Bun HMR",
    runtimes: ["bun"],
    files: {
      "src/app.ts": REACT_APP,
      "src/web/hyper.ts": REACT_HYPER_CLIENT,
      "src/web/index.html": REACT_INDEX_HTML,
      "src/web/styles.css": REACT_STYLES_CSS,
      "src/web/main.tsx": REACT_MAIN_TSX,
      "src/web/App.tsx": REACT_APP_TSX,
      "bunfig.toml": REACT_BUNFIG,
      "tsconfig.json": REACT_TSCONFIG,
      "package.json": REACT_PKG,
      "test/app.test.ts": REACT_TEST,
      ".gitignore": GITIGNORE,
      "README.md": README,
    },
    components: ["core", "client", "tanstack-query"],
  },
}

const CLOUDFLARE_WRANGLER = `{
  "$schema": "node_modules/wrangler/config-schema.json",
  "name": "my-hyper-app",
  "main": "src/app.ts",
  "compatibility_date": "2026-12-01"
}
`

const CLOUDFLARE_PKG = `{
  "name": "my-hyper-app",
  "type": "module",
  "private": true,
  "scripts": {
    "dev": "wrangler dev",
    "deploy": "wrangler deploy",
    "build": "wrangler deploy --dry-run --outdir dist",
    "test": "bun test",
    "typecheck": "tsc --noEmit"
  },
  "devDependencies": {
    "@types/bun": "^1.5.0",
    "@usehyper/cli": "^__HYPER_CLI_VERSION__",
    "typescript": "^5.8.0",
    "wrangler": "^4.0.0"
  }
}
`

const CLOUDFLARE_TSCONFIG = `{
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
    "paths": {
      "@hyper/*": ["./src/hyper/*", "./src/hyper/*/index.ts"]
    }
  },
  "include": ["src/**/*.ts", "test/**/*.ts"],
  "exclude": [
    "src/hyper/core/bun.ts",
    "src/hyper/core/node.ts",
    "src/hyper/core/adapters/bun.ts",
    "src/hyper/core/adapters/node.ts",
    "src/hyper/core/adapters/node-request.ts",
    "src/hyper/core/platform/bun.ts",
    "src/hyper/core/platform/node.ts",
    "src/hyper/core/platform/node-response.ts"
  ]
}
`

const CLOUDFLARE_TEST = `import { describe, expect, test } from "bun:test"
import { invoke } from "@hyper/core"
import { app } from "../src/app.ts"

describe("app", () => {
  test("GET /health returns ok", async () => {
    const res = await invoke(app, { method: "GET", path: "/health" })
    expect(res.status).toBe(200)
    expect(res.data).toEqual({ ok: true })
  })
})
`

const NODE_SERVER = `import { node } from "@hyper/core/node"
import { app } from "./app.ts"

const port = Number(process.env.PORT ?? 3000)
const server = await node.serve(app, { port, hostname: "0.0.0.0" })
console.log(\`Listening on \${server.url}\`)
`

const NODE_PKG = `{
  "name": "my-hyper-app",
  "type": "module",
  "private": true,
  "scripts": {
    "dev": "tsx watch src/server.ts",
    "start": "node dist/server.js",
    "build": "esbuild src/server.ts --bundle --platform=node --format=esm --outfile=dist/server.js",
    "test": "bun test",
    "typecheck": "tsc --noEmit"
  },
  "devDependencies": {
    "@types/bun": "^1.5.0",
    "@types/node": "^22.0.0",
    "@usehyper/cli": "^__HYPER_CLI_VERSION__",
    "esbuild": "^0.25.0",
    "tsx": "^4.19.0",
    "typescript": "^5.8.0"
  }
}
`

const NODE_TSCONFIG = `{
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
    "paths": {
      "@hyper/*": ["./src/hyper/*", "./src/hyper/*/index.ts"]
    }
  },
  "include": ["src/**/*.ts", "test/**/*.ts"],
  "exclude": [
    "src/hyper/core/bun.ts",
    "src/hyper/core/cloudflare.ts",
    "src/hyper/core/adapters/bun.ts",
    "src/hyper/core/adapters/cloudflare.ts",
    "src/hyper/core/platform/bun.ts"
  ]
}
`

/** Whether a template supports the requested target runtime. */
export function templateSupportsRuntime(template: Template, runtime: HyperRuntime): boolean {
  return !template.runtimes || template.runtimes.includes(runtime)
}

/** Adapt a base template's files for Bun, Cloudflare Workers, or Node.js. */
export function renderTemplateFiles(
  template: Template,
  runtime: HyperRuntime,
): Record<string, string> {
  if (runtime === "bun") return { ...template.files }

  const files: Record<string, string> = { ...template.files }
  const rawApp = files["src/app.ts"] ?? MINIMAL_APP

  if (runtime === "cloudflare") {
    const adaptedApp = rawApp.replace(
      "export default new Hyper()",
      "export const app = new Hyper()",
    )
    files["src/app.ts"] =
      `import { cloudflare } from "@hyper/core/cloudflare"\n${adaptedApp}\nexport default cloudflare.serve(app)\n`
    files["wrangler.jsonc"] = CLOUDFLARE_WRANGLER
    files["package.json"] = CLOUDFLARE_PKG
    files["tsconfig.json"] = CLOUDFLARE_TSCONFIG
    files["test/app.test.ts"] = CLOUDFLARE_TEST
    files[".gitignore"] = `${GITIGNORE}.wrangler/\n`
    return files
  }

  // Node.js
  const adaptedApp = rawApp.replace("export default new Hyper()", "export const app = new Hyper()")
  files["src/app.ts"] = `${adaptedApp}\nexport default app\n`
  files["src/server.ts"] = NODE_SERVER
  files["package.json"] = NODE_PKG
  files["tsconfig.json"] = NODE_TSCONFIG
  return files
}
