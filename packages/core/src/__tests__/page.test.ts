import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { serve } from "../adapters/bun.ts"
import {
  DEFAULT_RESPONSE_HEADERS,
  type HtmlBundleLike,
  Hyper,
  notFound,
  ok,
  testApp,
} from "../index.ts"
import { analyzeAppFindings, inspectPerformance } from "../tooling/inspect.ts"

async function makeTempHtmlBundle(
  dir: string,
  name: string,
  title: string,
  scriptContent?: string,
): Promise<HtmlBundleLike> {
  const scriptFile = `${name}.tsx`
  if (scriptContent !== undefined) {
    await writeFile(join(dir, scriptFile), scriptContent)
  }
  const htmlPath = join(dir, `${name}.html`)
  await writeFile(
    htmlPath,
    `<!doctype html><html><head><title>${title}</title></head><body><div id="root"></div>${
      scriptContent !== undefined ? `<script type="module" src="./${scriptFile}"></script>` : ""
    }</body></html>`,
  )
  const mod = (await import(htmlPath)) as { default: HtmlBundleLike }
  return mod.default
}

describe("Hyper.page() — Bun HTMLBundle mounting", () => {
  test("serves bundled HTML + TSX via Bun.serve while API routes and /api/* 404 win over /*", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-page-"))
    try {
      const index = await makeTempHtmlBundle(
        dir,
        "index",
        "Hyper React App",
        `const el = document.getElementById("root"); if (el) el.textContent = "mounted";`,
      )

      const app = new Hyper()
        .get("/api/todos", () => ok([{ id: "1", title: "Ship React" }]))
        .get("/api/todos/:id", ({ params }) => ok({ id: params.id }))
        .all("/api/*", () => notFound("API route not found"))
        .page("/*", index)

      expect(app.pageList.length).toBe(1)
      expect(app.pageList[0]!.path).toBe("/*")
      expect(app.development).toEqual({ hmr: true, console: true })

      const server = serve(app, { port: 0, development: false })
      try {
        const base = `http://127.0.0.1:${server.port}`

        // Exact root serves bundled HTML
        const home = await fetch(`${base}/`)
        expect(home.status).toBe(200)
        expect(home.headers.get("content-type")).toContain("text/html")
        const homeHtml = await home.text()
        expect(homeHtml).toContain("Hyper React App")

        // SPA client route falls through to /*
        const deep = await fetch(`${base}/dashboard/settings`)
        expect(deep.status).toBe(200)
        expect(await deep.text()).toContain("Hyper React App")

        // API routes beat /*
        const todos = await fetch(`${base}/api/todos`)
        expect(todos.status).toBe(200)
        expect(await todos.json()).toEqual([{ id: "1", title: "Ship React" }])

        const one = await fetch(`${base}/api/todos/42`)
        expect(one.status).toBe(200)
        expect(await one.json()).toEqual({ id: "42" })

        // Unknown /api/* returns JSON 404, not SPA HTML
        const missing = await fetch(`${base}/api/does-not-exist`)
        expect(missing.status).toBe(404)
        expect(missing.headers.get("content-type")).toContain("application/json")
      } finally {
        await server.stop(true)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("preRoute plugins (e.g. CORS + OPTIONS preflight) are not shadowed by wildcard .page('/*')", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-page-preroute-"))
    try {
      const index = await makeTempHtmlBundle(dir, "index", "PreRoute App")
      let preRouteHits = 0

      const corsLike = {
        name: "test-cors",
        request: {
          preRoute: ({ req }: { readonly req: Request }) => {
            preRouteHits++
            if (req.method === "OPTIONS") {
              return new Response(null, {
                status: 204,
                headers: { "access-control-allow-origin": "https://app.example.com" },
              })
            }
            return undefined
          },
          onResponse: ({ res }: { readonly res: Response }) => {
            res.headers.set("access-control-allow-origin", "https://app.example.com")
          },
        },
      }

      const app = new Hyper()
        .use(corsLike)
        .get("/api/ping", () => ok({ pong: true }))
        .page("/*", index)

      const server = serve(app, { port: 0, development: false })
      try {
        const base = `http://127.0.0.1:${server.port}`

        const preflight = await fetch(`${base}/api/ping`, { method: "OPTIONS" })
        expect(preflight.status).toBe(204)
        expect(preflight.headers.get("access-control-allow-origin")).toBe("https://app.example.com")

        const api = await fetch(`${base}/api/ping`)
        expect(api.status).toBe(200)
        expect(api.headers.get("access-control-allow-origin")).toBe("https://app.example.com")
        expect(await api.json()).toEqual({ pong: true })
        expect(preRouteHits).toBeGreaterThanOrEqual(2)

        const spa = await fetch(`${base}/settings`)
        expect(spa.status).toBe(200)
        expect(await spa.text()).toContain("PreRoute App")
      } finally {
        await server.stop(true)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("app.fetch() / testApp() serves pages with longest-prefix matching and security headers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-page-fetch-"))
    try {
      const main = await makeTempHtmlBundle(dir, "main", "Main SPA")
      const admin = await makeTempHtmlBundle(dir, "admin", "Admin SPA")

      const app = new Hyper({ security: { headers: true } })
        .get("/api/ok", () => ok({ ok: true }))
        .page("/*", main)
        .page("/admin/*", admin)

      const isolated = testApp(app)

      const r1 = await isolated.fetch(new Request("http://local/"))
      expect(r1.status).toBe(200)
      expect(r1.headers.get("content-type")).toBe("text/html; charset=utf-8")
      expect(r1.headers.get("x-content-type-options")).toBe(
        DEFAULT_RESPONSE_HEADERS["x-content-type-options"]!,
      )
      expect(await r1.text()).toContain("Main SPA")

      const r2 = await isolated.fetch(new Request("http://local/admin/users"))
      expect(r2.status).toBe(200)
      expect(await r2.text()).toContain("Admin SPA")

      const head = await app.fetch(new Request("http://local/admin", { method: "HEAD" }))
      expect(head.status).toBe(200)
      expect(await head.text()).toBe("")

      // Non-GET/HEAD misses on pages still return 404
      const post = await app.fetch(new Request("http://local/other", { method: "POST" }))
      expect(post.status).toBe(404)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("fails closed on middleware, guarded sub-apps, invalid bundles, and duplicate paths", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-page-guard-"))
    try {
      const index = await makeTempHtmlBundle(dir, "index", "Guarded")

      // 1. Registering .page() after instance middleware throws
      expect(() => new Hyper().use(({ next }) => next()).page("/*", index)).toThrow(
        /cannot register `\.page\(\)` after instance middleware/,
      )

      // 2. Passing a raw string instead of HTMLBundle throws
      expect(() => new Hyper().page("/", "./index.html" as unknown as HtmlBundleLike)).toThrow(
        /expected a Bun HTMLBundle/,
      )

      // 3. Duplicate path between API route and page throws on build()
      expect(() =>
        new Hyper()
          .get("/", () => "hi")
          .page("/", index)
          .build(),
      ).toThrow(/Duplicate route\/page path: \//)

      // 4. Duplicate page paths throw on build()
      expect(() => new Hyper().page("/", index).page("/", index).build()).toThrow(
        /Duplicate route\/page path: \//,
      )

      // 5. Mounting a sub-app with pages under parent middleware throws
      const sub = new Hyper().page("/*", index)
      expect(() => new Hyper().use(({ next }) => next()).use("/app", sub)).toThrow(
        /contains `\.page\(\)` entries under active middleware/,
      )

      // 6. Mounting a clean sub-app prefixes page paths
      const root = new Hyper().use("/dash", sub)
      expect(root.pageList).toHaveLength(1)
      expect(root.pageList[0]!.path).toBe("/dash/*")
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("development getter respects explicit options and defaults only when pages exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-page-dev-"))
    try {
      const index = await makeTempHtmlBundle(dir, "index", "Dev")
      expect(new Hyper().development).toBeUndefined()
      expect(new Hyper().page("/", index).development).toEqual({ hmr: true, console: true })
      expect(new Hyper({ development: false }).page("/", index).development).toBe(false)
      expect(
        new Hyper({ development: { hmr: true, console: false } }).page("/", index).development,
      ).toEqual({ hmr: true, console: false })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("inspectPerformance flags missing /api/* boundary and CSP+HMR note", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hyper-page-inspect-"))
    try {
      const index = await makeTempHtmlBundle(dir, "index", "Inspect")
      const app = new Hyper()
        .use({ name: "@hyper/csp" })
        .get("/api/items", () => ok([]))
        .page("/*", index)

      const profile = inspectPerformance(app)
      expect(profile.appFlags.pageCount).toBe(1)
      expect(profile.appFlags.pagePaths).toEqual(["/*"])

      const findings = analyzeAppFindings(profile)
      expect(findings.some((f) => f.id === "page-api-not-found-boundary")).toBe(true)
      expect(findings.some((f) => f.id === "page-csp-hmr-dev")).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("bun compile --production --trim embeds .page() HTMLBundle into a standalone binary ($bunfs)", async () => {
    const srcDir = await mkdtemp(join(tmpdir(), "hyper-page-compile-src-"))
    const runDir = await mkdtemp(join(tmpdir(), "hyper-page-compile-run-"))
    try {
      await writeFile(
        join(srcDir, "client.tsx"),
        `export const greeting = "hello-from-bunfs"; console.log(greeting);`,
      )
      await writeFile(
        join(srcDir, "index.html"),
        `<!doctype html><html><head><title>Single Binary React</title></head><body><div id="root"></div><script type="module" src="./client.tsx"></script></body></html>`,
      )
      const corePath = JSON.stringify(join(import.meta.dir, "../index.ts"))
      const entry = join(srcDir, "server.ts")
      await writeFile(
        entry,
        `import { Hyper, ok } from ${corePath}
import index from "./index.html"
const app = new Hyper()
  .get("/api/ping", () => ok({ ok: true }))
  .page("/*", index)
  .listen({ port: 0, banner: false, development: false })
console.log("PORT=" + app.server!.port)
`,
      )

      const binPath = join(runDir, "fullstack-app")
      const compile = Bun.spawn(
        [
          "bun",
          "compile",
          "--production",
          "--trim",
          `--tsconfig-override=${join(import.meta.dir, "../../../../tsconfig.base.json")}`,
          `--outfile=${binPath}`,
          entry,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      const [cOut, cErr, cCode] = await Promise.all([
        compile.stdout.text(),
        compile.stderr.text(),
        compile.exited,
      ])
      expect(cCode, cOut + cErr).toBe(0)

      // Delete the source folder completely before running the binary from an empty directory.
      await rm(srcDir, { recursive: true, force: true })

      const child = Bun.spawn([binPath], {
        cwd: runDir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, NODE_ENV: "production" },
      })
      try {
        const reader = child.stdout.getReader()
        const decoder = new TextDecoder()
        let buf = ""
        let port = 0
        while (port === 0) {
          const { value, done } = await reader.read()
          if (done) break
          buf += decoder.decode(value, { stream: true })
          const m = /PORT=(\d+)/.exec(buf)
          if (m) port = Number(m[1])
        }
        reader.releaseLock()
        expect(port).toBeGreaterThan(0)

        const base = `http://127.0.0.1:${port}`
        const api = await fetch(`${base}/api/ping`)
        expect(api.status).toBe(200)
        expect(await api.json()).toEqual({ ok: true })

        const page = await fetch(`${base}/any/client/route`)
        expect(page.status).toBe(200)
        const html = await page.text()
        expect(html).toContain("Single Binary React")

        // Verify the embedded JS asset itself is served from $bunfs with no external folder.
        const scriptMatch = /src="([^"]+\.js)"/.exec(html)
        expect(scriptMatch).not.toBeNull()
        const asset = await fetch(new URL(scriptMatch![1]!, base).toString())
        expect(asset.status).toBe(200)
        expect(await asset.text()).toContain("hello-from-bunfs")
      } finally {
        child.kill("SIGKILL")
        await child.exited
      }
    } finally {
      await rm(srcDir, { recursive: true, force: true })
      await rm(runDir, { recursive: true, force: true })
    }
  }, 60_000)
})
