import { describe, expect, test } from "bun:test"
import { Hyper, ok } from "../index.ts"
import type { HyperPlugin, Middleware, StandardSchemaV1 } from "../index.ts"

type Ctx = { user?: string; db?: object }

/** Stand-in for auth/session middleware: stores the caller on `ctx`. */
const identify: Middleware = ({ ctx, req, next }) => {
  const user = req.headers.get("x-user")
  if (user !== null) (ctx as Ctx).user = user
  return next()
}
const identifyPlugin: HyperPlugin = {
  name: "identify",
  request: {
    before({ ctx, req }) {
      const user = req.headers.get("x-user")
      if (user !== null) (ctx as Ctx).user = user
    },
    after({ ctx, res }) {
      res.headers.set("x-after-user", (ctx as Ctx).user ?? "none")
    },
  },
}
const passthrough: StandardSchemaV1 = {
  "~standard": { version: 1, vendor: "test", validate: (value) => ({ value }) },
}
const whoami = async ({ ctx }: { ctx: unknown }) => {
  await Bun.sleep(15)
  return ok({ user: (ctx as Ctx).user ?? null })
}
const db = {}

const APPS: Record<string, () => Hyper> = {
  middleware: () => new Hyper().use(identify),
  "middleware + decorate": () => new Hyper().decorate(() => ({ db })).use(identify) as Hyper,
  "middleware + derive": () => new Hyper().derive(() => ({ r: 1 })).use(identify) as Hyper,
  "middleware, minimal security": () =>
    new Hyper().security({ headers: false, rejectMethodOverride: false }).use(identify),
  "plugin hooks": () => new Hyper().use(identifyPlugin),
}
const ROUTES = [
  ["GET", "/static"],
  ["GET", "/param/1"],
  ["GET", "/query?a=1"],
  ["POST", "/body"],
  ["POST", "/validated"],
] as const

function build(make: () => Hyper) {
  return make()
    .get("/static", whoami)
    .get("/param/:id", whoami)
    .get("/query", { query: passthrough }, whoami)
    .post("/body", whoami)
    .post("/validated", { body: passthrough }, whoami)
    .build()
}

describe.each(Object.keys(APPS))("ctx is private to each request: %s", (name) => {
  const app = build(APPS[name]!)

  for (const transport of ["fetch", "server"] as const) {
    test.each(ROUTES)(`${transport}: %s %s`, async (method, path) => {
      const server =
        transport === "server"
          ? Bun.serve({ port: 0, routes: app.routes as Record<string, Response>, fetch: app.fetch })
          : null
      const send = async (user?: string) => {
        const init: RequestInit = {
          method,
          headers: { "content-type": "application/json", ...(user && { "x-user": user }) },
          ...(method === "POST" && { body: '{"a":1}' }),
        }
        const res = server
          ? await fetch(new URL(path, server.url), init)
          : await app.fetch(new Request(`http://local${path}`, init))
        const after = res.headers.get("x-after-user")
        const { user: seen } = (await res.json()) as { user: string | null }
        if (after !== null) expect(after).toBe(seen ?? "none")
        return seen
      }
      try {
        await send() // Compile the native route before racing.
        const users = ["alice", "bob", "carol"]
        const seen = await Promise.all(
          users.map(async (user, i) => {
            await Bun.sleep(i * 4)
            return send(user)
          }),
        )
        expect(seen).toEqual(users)
        expect(await send()).toBeNull()
      } finally {
        await server?.stop(true)
      }
    })
  }
})

test("decorated singletons keep their identity across requests", async () => {
  const seen: unknown[] = []
  const app = new Hyper()
    .decorate(() => ({ db }))
    .get("/", ({ ctx }) => {
      seen.push(ctx.db)
      return "ok"
    })
  await app.fetch(new Request("http://local/"))
  await app.fetch(new Request("http://local/"))
  expect(seen[0]).toBe(db)
  expect(seen[1]).toBe(db)
})
