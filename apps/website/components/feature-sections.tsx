"use client"

import { useState } from "react"
import { CodePanel } from "./code-panel"
import { CREATE_CMD } from "./create-command"

const EXAMPLES = {
  Routes: {
    filename: "src/app.ts",
    code: `import { Hyper, created, notFound, ok } from "@hyper/core"
import { z } from "zod"

const CreateUser = z.object({
  name: z.string().min(1),
  email: z.string().email(),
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
  })
  .listen(Number(process.env.PORT ?? 3000))`,
  },
  Run: {
    filename: "terminal",
    code: `${CREATE_CMD}
cd app
bun run dev

curl http://localhost:3000/users/1
curl -X POST http://localhost:3000/users \\
  -H "content-type: application/json" \\
  -d '{"name":"Grace","email":"grace@hyperjs.ai"}'`,
    copyText: `${CREATE_CMD}\ncd app\nbun run dev`,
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
import { build } from "./client/client.ts"

const api = build({ baseUrl: "http://localhost:3000" })

const users = await api.get.users()
const ada = await api.get.users.id({ params: { id: "1" } })
const grace = await api.post.users({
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
  .get("/docs", ({ req }) => docs.docs(req))
  .listen(3000)`,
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

type TabName = keyof typeof EXAMPLES

export function StarterExamples() {
  const [tab, setTab] = useState<TabName>("Routes")

  return (
    <section id="examples" className="home-section">
      <div className="home-heading">
        <h2>Your first API.</h2>
        <div className="home-tabs" role="tablist" aria-label="Starter project">
          {(Object.keys(EXAMPLES) as TabName[]).map((name) => (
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
        <CodePanel key={tab} {...EXAMPLES[tab]} />
      </div>
    </section>
  )
}
