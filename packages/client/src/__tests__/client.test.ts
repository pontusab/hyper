import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { Hyper, app, created, notFound, ok, route, toClientManifest } from "@hyper/core"
import { applyPathParams, createClient } from "../client.ts"
import { generateClient } from "../codegen.ts"
import { queryOptions } from "../tanstack-query.ts"
import type { Transport } from "../types.ts"

function appAsTransport(a: ReturnType<typeof app>, baseUrl = "http://local"): Transport {
  return {
    async request({ method, url, body, headers }) {
      const full = url.startsWith("http") ? url : `${baseUrl}${url}`
      const req = new Request(full, {
        method,
        ...(body !== undefined && {
          body: typeof body === "string" ? body : JSON.stringify(body),
        }),
        headers: {
          "content-type": "application/json",
          ...headers,
        },
      })
      const res = await a.fetch(req)
      const ct = res.headers.get("content-type") ?? ""
      const data = ct.includes("application/json") ? await res.json() : await res.text()
      return { status: res.status, data, headers: res.headers }
    },
  }
}

describe("client", () => {
  test("applyPathParams fills :param", () => {
    expect(applyPathParams("/users/:id", { id: "42" })).toBe("/users/42")
    expect(applyPathParams("/users/:id/:k", { id: "a", k: "b" })).toBe("/users/a/b")
    expect(() => applyPathParams("/:missing", {})).toThrow()
  })

  test("createClient.call round-trips against an in-process app", async () => {
    const a = app({
      routes: [
        route.get("/users/:id").handle(({ params }) => ok({ id: params.id })),
        route.post("/users").handle(() => created({ id: "u1" })),
      ],
    })
    const client = createClient(appAsTransport(a))
    const getUser = await client.call<{ id: string }>({
      method: "GET",
      path: "/users/:id",
      params: { id: "42" },
    })
    expect(getUser.id).toBe("42")

    const createUser = await client.call<{ id: string }>({
      method: "POST",
      path: "/users",
      body: { name: "x" },
    })
    expect(createUser.id).toBe("u1")
  })

  test("createClient throws structured error with code+message on 4xx/5xx", async () => {
    const a = app({
      routes: [route.get("/missing").handle(() => ok({ ok: true }))],
    })
    const client = createClient(appAsTransport(a))
    await expect(client.call({ method: "GET", path: "/does-not-exist" })).rejects.toThrow(
      /No route for/,
    )
  })
})

describe("codegen", () => {
  test("emits runtime + declaration from a client manifest", () => {
    const a = app({
      routes: [
        route
          .get("/users")
          .meta({ name: "users.list" })
          .handle(() => ok([])),
        route
          .post("/users")
          .meta({ name: "users.create" })
          .handle(() => created({ id: "u1" })),
        route
          .get("/users/:id")
          .meta({ name: "users.get" })
          .handle(() => ok({ id: "u1" })),
      ],
    })
    const out = generateClient({
      manifest: toClientManifest(a),
      baseUrl: "http://localhost:3000",
      rootName: "api",
    })
    expect(out.runtime).toContain("createClient")
    expect(out.runtime).toContain("/users")
    expect(out.declaration).toContain("users: {")
    expect(out.declaration).toContain("list: {")
    expect(out.declaration).toContain("create: {")
    expect(out.declaration).toContain("get: {")
  })

  test("resultTypes: true emits Result<T, Errors> tagged unions", () => {
    const stubSchema = {
      "~standard": { version: 1, vendor: "test", validate: (v: unknown) => ({ value: v }) },
    } as unknown as import("@hyper/core").StandardSchemaV1
    const a = app({
      routes: [
        route
          .get("/users/:id")
          .meta({ name: "users.get" })
          .throws({ 404: stubSchema })
          .errors({ email_exists: stubSchema })
          .handle(() => ok({ id: "u1" })),
      ],
    })
    const out = generateClient({
      manifest: toClientManifest(a),
      baseUrl: "http://localhost:3000",
      rootName: "api",
      resultTypes: true,
    })
    expect(out.declaration).toContain('Promise<Result<T, 404, "email_exists">>')
    expect(out.runtime).toContain("ok: false")
  })
})

describe("generated client", () => {
  const jsonSchema = (schema: Record<string, unknown>) =>
    ({
      "~standard": {
        version: 1,
        vendor: "test",
        validate: (value: unknown) => ({ value }),
        jsonSchema: { input: () => schema, output: () => schema },
      },
    }) as unknown as import("@hyper/core").StandardSchemaV1

  const a = new Hyper()
    .get("/users", () => ok([]))
    .get("/users/:id", ({ params }) =>
      params.id === "x" ? notFound({ code: "user_missing", message: "nope" }) : ok(params),
    )
    .post(
      "/users",
      {
        meta: { name: "users.create" },
        body: jsonSchema({
          type: "object",
          properties: { email: { type: "string" }, role: { enum: ["admin", "member"] } },
          required: ["email"],
        }),
      },
      ({ body }) => ok(body),
    )
    .get(
      "/teams/:id",
      {
        meta: { name: "teams.get" },
        responses: {
          200: jsonSchema({
            type: "object",
            properties: { id: { type: "string" }, size: { type: "number" } },
            required: ["id", "size"],
          }),
          202: jsonSchema({
            type: "object",
            properties: { pending: { const: true } },
            required: ["pending"],
          }),
        },
      },
      ({ params }) => ok({ id: params.id, size: 3 }),
    )
    .build()

  type Generated = { build: (opts: { transport: Transport }) => any }
  async function load(resultTypes: boolean, check?: string) {
    const dir = mkdtempSync(join(import.meta.dir, "generated-"))
    try {
      const out = generateClient({ manifest: toClientManifest(a), resultTypes })
      await Bun.write(join(dir, "client.js"), out.runtime)
      await Bun.write(join(dir, "client.d.ts"), out.declaration)
      const mod = (await import(join(dir, "client.js"))) as Generated
      let types = ""
      if (check) {
        await Bun.write(join(dir, "check.ts"), check)
        const tsc = Bun.spawnSync(["bun", "check", "--no-script", join(dir, "check.ts")], {
          cwd: join(import.meta.dir, "../.."),
          stderr: "pipe",
        })
        types = tsc.stdout.toString() + tsc.stderr.toString()
      }
      return { api: mod.build({ transport: appAsTransport(a) }), types }
    } finally {
      rmSync(dir, { recursive: true })
    }
  }

  test("includes every unnamed route and gives each its own query key", async () => {
    const { api } = await load(false)
    expect(await api.getUsers()).toEqual([])
    expect(await api.getUsersById({ params: { id: 7 } })).toEqual({ id: "7" })
    const key = (leaf: any, input?: any) => JSON.stringify(queryOptions(leaf, input).queryKey)
    const input = { params: { id: "1" }, signal: new AbortController().signal }
    expect(key(api.getUsers)).toBe('["hyper","GET","/users",{}]')
    expect(key(api.getUsersById, input)).toBe('["hyper","GET","/users/:id",{"params":{"id":"1"}}]')
  })

  test("result types report the server's error code", async () => {
    const { api } = await load(true)
    expect(await api.getUsersById({ params: { id: "x" } })).toMatchObject({
      ok: false,
      error: { status: 404, code: "user_missing", message: "nope" },
    })
    expect(await api.getUsers()).toEqual({ ok: true, data: [] })
  })

  test("a path param can't climb to another route", () => {
    for (const id of ["..", ".", ""]) {
      expect(() => applyPathParams("/users/:id/posts", { id })).toThrow(/path param/)
    }
  })

  test("refuses two routes with the same name, and a name inside another", () => {
    const named = (x: string, y: string) =>
      toClientManifest(
        new Hyper()
          .get("/a", { meta: { name: x } }, () => ok({}))
          .get("/b", { meta: { name: y } }, () => ok({})),
      )
    for (const [x, y] of [
      ["users.get", "users.get"],
      ["users", "users.get"],
      ["users.get", "users"],
    ] as const) {
      expect(() => generateClient({ manifest: named(x, y) })).toThrow(/GET \/a and GET \/b/)
    }
  })

  test("inputs are type-checked", async () => {
    const { types } = await load(
      false,
      `import { queryOptions } from "@hyper/client/tanstack-query"
import { api } from "./client.js"
const ok1: Promise<{ id: string }> = api.getUsersById<{ id: string }>({ params: { id: "1" } })
const ok2 = api.users.create({ body: { email: "a@b.c", role: "admin" } })
const ok3 = [api.getUsers(), queryOptions(api.getUsers), queryOptions(api.getUsersById, { params: { id: 1 } })]
void [ok1, ok2, ok3]
// @ts-expect-error id is required
api.getUsersById()
// @ts-expect-error id is required
queryOptions(api.getUsersById)
// @ts-expect-error email is required
api.users.create({ body: { wrong: 123 } })
// @ts-expect-error not a role
api.users.create({ body: { email: "a", role: "owner" } })
`,
    )
    expect(types).toContain("No type errors")
  })

  test("declared responses type the result, and naming a type still works", async () => {
    const { api, types } = await load(
      false,
      `import { api } from "./client.js"
const team = await api.teams.get({ params: { id: "1" } })
if ("size" in team) {
  const size: number = team.size
  void size
} else {
  const pending: true = team.pending
  void pending
}
const named: { custom: string } = await api.teams.get<{ custom: string }>({ params: { id: "1" } })
void named
// @ts-expect-error not every result has a size
team.size
// @ts-expect-error routes without declared responses stay unknown
;(await api.getUsers()).length
`,
    )
    expect(types).toContain("No type errors")
    expect(await api.teams.get({ params: { id: "1" } })).toEqual({ id: "1", size: 3 })
  })
})
