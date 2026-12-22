import { describe, expect, test } from "bun:test"
import { Hyper, ok } from "@hyper/core"
import { basicAuth } from "../index.ts"

const b64 = (s: string): string => `Basic ${Buffer.from(s, "utf8").toString("base64")}`

describe("@hyper/basic-auth", () => {
  test("verifies static credentials and sets WWW-Authenticate challenge on 401", async () => {
    const app = new Hyper()
      .use(basicAuth({ username: "ops", password: "p:w:with:colons", realm: "Admin" }))
      .get("/status", ({ ctx }) => ok({ user: ctx.basicUser }))

    const unauth = await app.fetch(new Request("http://local/status"))
    expect(unauth.status).toBe(401)
    expect(unauth.headers.get("www-authenticate")).toBe('Basic realm="Admin", charset="UTF-8"')

    const wrong = await app.fetch(
      new Request("http://local/status", { headers: { authorization: b64("ops:nope") } }),
    )
    expect(wrong.status).toBe(401)

    const valid = await app.fetch(
      new Request("http://local/status", {
        headers: { authorization: b64("ops:p:w:with:colons") },
      }),
    )
    expect(valid.status).toBe(200)
    expect(await valid.json()).toEqual({ user: "ops" })
  })

  test("supports users map and async verify callback", async () => {
    const app = new Hyper()
      .use(
        basicAuth({
          users: { alice: "secret1" },
          verify: async (u, p) => u === "bob" && p === "secret2",
        }),
      )
      .get("/x", ({ ctx }) => ok({ user: ctx.basicUser }))

    const r1 = await app.fetch(
      new Request("http://local/x", { headers: { authorization: b64("alice:secret1") } }),
    )
    expect(await r1.json()).toEqual({ user: "alice" })

    const r2 = await app.fetch(
      new Request("http://local/x", { headers: { authorization: b64("bob:secret2") } }),
    )
    expect(await r2.json()).toEqual({ user: "bob" })
  })

  test("throws at boot when no credentials or verify callback supplied", () => {
    expect(() => basicAuth({})).toThrow(/username/)
  })
})

test("refuses to boot with an empty password", () => {
  expect(() => basicAuth({ username: "admin", password: "" })).toThrow(/password is empty/)
  expect(() => basicAuth({ users: { admin: undefined as unknown as string } })).toThrow(
    /password is empty/,
  )
})
