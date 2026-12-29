import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { betterAuth as createAuth } from "better-auth"
import { memoryAdapter } from "better-auth/adapters/memory"
import { billing } from "@hyper/billing"
import { Hyper } from "@hyper/core"
import { betterAuth, requireSession, withAuth } from "../index.ts"

const make = (options: { basePath?: string } = {}) =>
  createAuth({
    ...options,
    baseURL: "http://localhost:3000",
    secret: "a-test-secret-that-is-long-enough-to-pass",
    database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
    emailAndPassword: { enabled: true },
    user: { additionalFields: { plan: { type: "string", defaultValue: "free", input: false } } },
    telemetry: { enabled: false },
  })

const url = (path: string): string => `http://localhost:3000${path}`

async function signUp(
  app: { fetch: (r: Request) => Response | Promise<Response> },
  base = "/api/auth",
) {
  const res = await app.fetch(
    new Request(url(`${base}/sign-up/email`), {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:3000" },
      body: JSON.stringify({ name: "Ada", email: "ada@example.com", password: "correct horse" }),
    }),
  )
  expect(res.status).toBe(200)
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ")
}

describe("@hyper/better-auth", () => {
  test("signs up, reads the typed session, and signs out", async () => {
    const auth = make()
    const app = new Hyper().use(betterAuth(auth)).get("/me", async ({ ctx }) => {
      const { user } = await ctx.auth.require()
      const plan: string | null | undefined = user.plan
      return { email: user.email, plan }
    })
    expect((await app.fetch(new Request(url("/me")))).status).toBe(401)

    const cookie = await signUp(app)
    const me = await app.fetch(new Request(url("/me"), { headers: { cookie } }))
    expect(await me.json()).toEqual({ email: "ada@example.com", plan: "free" })

    const out = await app.fetch(
      new Request(url("/api/auth/sign-out"), {
        method: "POST",
        headers: { cookie, origin: "http://localhost:3000", "content-type": "application/json" },
        body: "{}",
      }),
    )
    expect(out.status).toBe(200)
    expect((await app.fetch(new Request(url("/me"), { headers: { cookie } }))).status).toBe(401)
  })

  test("guards POST routes, whose body is read before the session", async () => {
    const auth = make()
    const app = new Hyper().use(betterAuth(auth))
    const posts = new Hyper()
      .use(withAuth(auth))
      .use(requireSession())
      .post("/posts", async ({ ctx, body }) => ({
        by: (await ctx.auth.require()).user.name,
        title: (body as { title: string }).title,
      }))
    app.use(posts)
    const cookie = await signUp(app)
    const post = (headers: Record<string, string>) =>
      app.fetch(
        new Request(url("/posts"), {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: '{"title":"Hi"}',
        }),
      )
    expect((await post({})).status).toBe(401)
    expect(await (await post({ cookie })).json()).toEqual({ by: "Ada", title: "Hi" })
  })

  test("billing routes added after it can read the session", async () => {
    const app = new Hyper().use(betterAuth(make())).use(
      billing<string, { id: string }>(
        {
          checkout: async () => "https://x.test",
          portal: async ({ id }) => `https://x.test/${id}`,
        },
        {
          customer: async ({ ctx }) => {
            const session = await ctx.auth.session()
            return session && { id: session.user.id }
          },
        },
      ),
    )
    expect((await app.fetch(new Request(url("/portal")))).status).toBe(401)
    const cookie = await signUp(app)
    const res = await app.fetch(new Request(url("/portal"), { headers: { cookie } }))
    expect(res.status).toBe(303)
  })

  test("doesn't pass on an address the client made up", async () => {
    let seen: string | null = "unset"
    const auth = make()
    const spy = {
      ...auth,
      handler: async (req: Request) => {
        seen = req.headers.get("x-forwarded-for")
        return new Response("ok")
      },
    } as typeof auth
    const app = new Hyper().use(betterAuth(spy))
    await app.fetch(new Request(url("/api/auth/ok"), { headers: { "x-forwarded-for": "6.6.6.6" } }))
    expect(seen).toBeNull()
  })

  test("works when the URL comes from the environment", async () => {
    const before = process.env.BETTER_AUTH_URL
    try {
      for (const [url, base] of [
        ["http://localhost:3000", "/api/auth"],
        ["http://localhost:3000/v3/auth", "/v3/auth"],
      ] as const) {
        process.env.BETTER_AUTH_URL = url
        // No `baseURL` or `basePath`, which also has to type-check.
        const auth = createAuth({
          secret: "a-test-secret-that-is-long-enough-to-pass",
          database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
          emailAndPassword: { enabled: true },
        })
        await signUp(new Hyper().use(betterAuth(auth)), base)
      }
    } finally {
      if (before === undefined) delete process.env.BETTER_AUTH_URL
      else process.env.BETTER_AUTH_URL = before
    }
  })

  test("follows basePath and the app's prefix, and refuses a mismatch", async () => {
    const auth = make({ basePath: "/v1/auth" })
    await signUp(new Hyper().use(betterAuth(auth)), "/v1/auth")
    await signUp(
      new Hyper({ prefix: "/v1" }).use(betterAuth(make({ basePath: "/v1/auth" }))),
      "/v1/auth",
    )
    expect(() => new Hyper({ prefix: "/v2" }).use(betterAuth(auth))).toThrow("prefix")
  })

  test("handles GET and POST auth routes on real Node.js node.serve() without crashing on NodeIncomingRequest", async () => {
    const nodeBin = Bun.which("node")
    if (!nodeBin) {
      if (process.env.CI || process.env.HYPER_REQUIRE_NODE) {
        throw new Error("Node.js binary not found on PATH while CI / HYPER_REQUIRE_NODE is set.")
      }
      return
    }

    const dir = await mkdtemp(join(import.meta.dir, "../../.tmp-better-auth-node-"))
    try {
      const entry = join(dir, "node-better-auth.ts")
      await writeFile(
        entry,
        `
import { Hyper } from "@hyper/core"
import { node } from "@hyper/core/node"
import { betterAuth, type BetterAuthInstance } from ${JSON.stringify(join(import.meta.dir, "../index.ts"))}

const stubAuth: BetterAuthInstance = {
  options: { basePath: "/api/auth" },
  async handler(req) {
    const body = req.method === "POST" ? await req.text() : null
    return Response.json({
      method: req.method,
      path: new URL(req.url).pathname,
      xff: req.headers.get("x-forwarded-for"),
      body,
    })
  },
  api: {
    async getSession() {
      return null
    },
  },
  $Infer: { Session: { user: null, session: null } },
}

const api = new Hyper().use(betterAuth(stubAuth))
const srv = await node.serve(api, { port: 0, shutdownSignals: false })
try {
  const rGet = await fetch(srv.url + "/api/auth/get-session", {
    headers: { "x-forwarded-for": "198.51.100.99" },
  })
  const getJson = await rGet.json()
  const rPost = await fetch(srv.url + "/api/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "198.51.100.99" },
    body: JSON.stringify({ email: "ada@example.com" }),
  })
  const postJson = await rPost.json()
  console.log(JSON.stringify({ get: [rGet.status, getJson], post: [rPost.status, postJson] }))
} finally {
  await srv.close(false)
}
`,
      )
      const built = await Bun.build({
        entrypoints: [entry],
        target: "node",
        conditions: ["node"],
        format: "esm",
        minify: true,
      })
      expect(built.success).toBe(true)
      const outPath = join(dir, "node-better-auth.mjs")
      await writeFile(outPath, await built.outputs[0]!.text())
      const proc = Bun.spawnSync([nodeBin, outPath], { stdout: "pipe", stderr: "pipe" })
      expect(proc.exitCode, proc.stderr.toString()).toBe(0)
      const res = JSON.parse(proc.stdout.toString().trim()) as Record<string, unknown>
      expect(res.get).toEqual([
        200,
        {
          method: "GET",
          path: "/api/auth/get-session",
          xff: "127.0.0.1",
          body: null,
        },
      ])
      expect(res.post).toEqual([
        200,
        {
          method: "POST",
          path: "/api/auth/sign-in/email",
          xff: "127.0.0.1",
          body: '{"email":"ada@example.com"}',
        },
      ])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
