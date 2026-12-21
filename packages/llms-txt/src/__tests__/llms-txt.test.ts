import { describe, expect, test } from "bun:test"
import { Hyper, ok } from "@hyper/core"
import { llmsTxtPlugin } from "../index.ts"

describe("@hyper/llms-txt", () => {
  test("pre-renders /llms.txt and /llms-full.txt from app routes with ETag 304 support", async () => {
    const app = new Hyper()
      .use(
        llmsTxtPlugin({
          title: "Hyper Demo API",
          description: "Fast Bun API for demo tasks.",
          baseUrl: "https://api.example.com",
          auth: "Use `Authorization: Bearer <key>`.",
          links: [{ title: "OpenAPI", url: "https://api.example.com/openapi.json" }],
        }),
      )
      .get("/v1/users", { meta: { name: "List users", tags: ["Users"] } }, () => ok([]))
      .post(
        "/v1/users",
        {
          meta: {
            name: "Create user",
            tags: ["Users"],
            examples: [
              { name: "basic", input: { body: { name: "Ada" } }, output: { status: 201 } },
            ],
          },
        },
        () => ok({ id: "1" }),
      )
      .get("/_internal", { meta: { internal: true } }, () => ok({ secret: true }))

    const indexRes = await app.fetch(new Request("http://local/llms.txt"))
    expect(indexRes.status).toBe(200)
    expect(indexRes.headers.get("content-type")).toBe("text/markdown; charset=utf-8")
    const indexMd = await indexRes.text()
    expect(indexMd).toContain("# Hyper Demo API")
    expect(indexMd).toContain("> Fast Bun API for demo tasks.")
    expect(indexMd).toContain("`GET /v1/users` — List users")
    expect(indexMd).toContain("`POST /v1/users` — Create user")
    expect(indexMd).not.toContain("/_internal")

    // ETag 304 check
    const etag = indexRes.headers.get("etag")!
    expect(etag).toBeTruthy()
    const notMod = await app.fetch(
      new Request("http://local/llms.txt", { headers: { "if-none-match": etag } }),
    )
    expect(notMod.status).toBe(304)

    // Full reference includes examples
    const fullRes = await app.fetch(new Request("http://local/llms-full.txt"))
    expect(fullRes.status).toBe(200)
    const fullMd = await fullRes.text()
    expect(fullMd).toContain("### `POST /v1/users`")
    expect(fullMd).toContain("Example (basic):")
    expect(fullMd).toContain('"Ada"')
  })
})
