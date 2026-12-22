import { describe, expect, test } from "bun:test"
import { Hyper, route } from "@hyper/core"
import { type LlmsTxtConfig, generateLlmsTxt, llmsTxt } from "../index.ts"

const routes = [
  route
    .get("/a")
    .meta({ name: "List", tags: ["Things"], deprecated: true })
    .handle(() => ({})),
  route
    .post("/b")
    .meta({ mcp: { description: "Does b" } })
    .handle(() => ({})),
  route
    .get("/hidden")
    .meta({ internal: true })
    .handle(() => ({})),
] as never

describe("generateLlmsTxt", () => {
  test("groups by tag and marks what's deprecated", () => {
    const { index, full } = generateLlmsTxt(routes)
    expect(index).toStartWith("# API Documentation\n")
    expect(index).toContain("## Things\n\n- `GET /a` — List *(deprecated)*")
    expect(index).toContain("## Endpoints\n\n- `POST /b`")
    expect(full).toContain("- MCP tool: Does b")
    expect(index + full).not.toContain("/hidden")
  })

  test("filter() can hide routes but not reveal internal ones", () => {
    const { index } = generateLlmsTxt(routes, { filter: (r) => r.path !== "/a" })
    expect(index).not.toContain("GET /a")
    expect(index).toContain("POST /b")
    expect(index).not.toContain("/hidden")
  })

  test("base URL, links, and sections", () => {
    const { index } = generateLlmsTxt([], {
      baseUrl: "https://api.test//",
      links: [{ title: "Docs", url: "https://docs.test" }],
      sections: [{ title: "Limits", content: "100/min" }],
    })
    expect(index).toContain("(https://api.test/llms-full.txt)")
    expect(index).toContain("- [Docs](https://docs.test)\n")
    expect(index).toContain("## Limits\n\n100/min")
  })
})

describe("llmsTxt()", () => {
  const send = (config: LlmsTxtConfig, path: string, init?: RequestInit) =>
    new Hyper()
      .use(llmsTxt(config))
      .get("/", () => ({}))
      .fetch(new Request(`http://local${path}`, init))

  test("custom paths replace the defaults, and the full one can be off", async () => {
    const config = { path: "/ai.txt", fullPath: false } as const
    const res = await send(config, "/ai.txt")
    expect(res.status).toBe(200)
    expect(await res.text()).not.toContain("llms-full")
    expect((await send(config, "/llms.txt")).status).toBe(404)
    expect((await send(config, "/llms-full.txt")).status).toBe(404)
  })

  test("HEAD sends the headers only, other methods aren't answered", async () => {
    const head = await send({}, "/llms.txt", { method: "HEAD" })
    expect(head.status).toBe(200)
    expect(Number(head.headers.get("content-length"))).toBeGreaterThan(0)
    expect(await head.text()).toBe("")
    expect((await send({}, "/llms.txt", { method: "POST" })).status).toBe(404)
  })
})
