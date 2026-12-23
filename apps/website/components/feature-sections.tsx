"use client"

import { useState } from "react"
import { CodePanel } from "./code-panel"
import { CreateCommand } from "./create-command"
import { Terminal } from "./terminal"

const EXAMPLES = {
  Routes: {
    filename: "src/app.ts",
    code: `import { Hyper, created, notFound, ok } from "@hyper/core"
import * as v from "valibot"

const CreateUser = v.object({
  name: v.pipe(v.string(), v.minLength(1)),
  email: v.pipe(v.string(), v.email()),
})

const users = new Map([["1", { id: "1", name: "Ada", email: "ada@hyperjs.ai" }]])

export default new Hyper()
  .get("/health", () => ok({ ok: true }))
  .get("/users", () => ok([...users.values()]))
  .get("/users/:id", ({ params }) => {
    const user = users.get(params.id)
    return user ? ok(user) : notFound({ code: "user_not_found" })
  })
  .post("/users", { body: CreateUser }, ({ body }) => {
    const user = { id: crypto.randomUUID(), ...body }
    users.set(user.id, user)
    return created(user)
  })`,
  },
  Test: {
    filename: "test/app.test.ts",
    code: `import { describe, expect, test } from "bun:test"
import app from "../src/app.ts"

describe("users", () => {
  test("GET /users/:id", async () => {
    const res = await app.fetch(new Request("http://localhost/users/1"))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ name: "Ada" })
  })

  test("POST /users", async () => {
    const res = await app.fetch(
      new Request("http://localhost/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Grace", email: "grace@hyperjs.ai" }),
      }),
    )
    expect(res.status).toBe(201)
  })
})`,
  },
  Client: {
    filename: "src/client.ts",
    code: `// bunx hyper add client && bunx hyper client ./client
import { build } from "./client/client.js"

const api = build({ baseUrl: "http://localhost:3000" })

const users = await api.getUsers()
const ada = await api.getUsersById({ params: { id: "1" } })
const grace = await api.postUsers({
  body: { name: "Grace", email: "grace@hyperjs.ai" },
})`,
  },
  OpenAPI: {
    filename: "src/docs.ts",
    code: `// bunx hyper add openapi && bunx hyper openapi openapi.json
import { Hyper } from "@hyper/core"
import { openapiHandlers } from "@hyper/openapi"
import api from "./app.ts"

const docs = openapiHandlers(api.build(), { title: "Users API", version: "1.0.0" })

export default new Hyper()
  .use(api)
  .get("/openapi.json", ({ req }) => docs.spec(req))
  .get("/docs", ({ req }) => docs.docs(req))`,
  },
  MCP: {
    filename: "src/mcp.ts",
    code: `// bunx hyper add mcp && bunx hyper mcp
import { Hyper, ok } from "@hyper/core"
import { mcpServer } from "@hyper/mcp"

const api = new Hyper().get(
  "/users",
  { meta: { name: "users.list", mcp: { description: "List all users" } } },
  () => ok([...users.values()]),
)

const mcp = mcpServer(api.build())
Bun.serve({ port: 5174, fetch: mcp.handle })`,
  },
  Build: {
    filename: "terminal · app/",
    code: `bunx hyper build
PORT=3000 ./dist/app

bunx hyper build --explain
bunx hyper build --bundle --minify`,
    copyText: "bunx hyper build\nPORT=3000 ./dist/app",
  },
} as const

type TabName = "Setup" | keyof typeof EXAMPLES

const TABS = ["Setup", ...Object.keys(EXAMPLES)] as TabName[]

export function StarterExamples() {
  const [tab, setTab] = useState<TabName>("Setup")

  return (
    <section id="examples" className="home-section">
      <div className="home-heading">
        <h2>Your first API.</h2>
        <div className="home-tabs" role="tablist" aria-label="Starter project">
          {TABS.map((name) => (
            <button
              key={name}
              type="button"
              role="tab"
              aria-selected={name === tab}
              onClick={() => setTab(name)}
            >
              {name}
            </button>
          ))}
        </div>
      </div>
      <div role="tabpanel" aria-label={tab}>
        {tab === "Setup" ? <Terminal /> : <CodePanel key={tab} {...EXAMPLES[tab]} />}
      </div>
      <div className="mt-8 flex justify-center">
        <CreateCommand location="terminal" className="max-w-sm sm:text-sm" />
      </div>
    </section>
  )
}
