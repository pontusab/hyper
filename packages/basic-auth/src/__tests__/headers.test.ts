import { describe, expect, test } from "bun:test"
import { Hyper } from "@hyper/core"
import { type BasicAuthConfig, basicAuth } from "../index.ts"

const encode = (s: string) => Buffer.from(s).toString("base64")
async function send(config: BasicAuthConfig, authorization?: string) {
  let reached = false
  const app = new Hyper().use(basicAuth(config)).get("/", ({ ctx }) => {
    reached = true
    return { user: ctx.basicUser }
  })
  const res = await app.fetch(
    new Request("http://local/", { headers: authorization ? { authorization } : {} }),
  )
  return { status: res.status, reached, body: (await res.json()) as { user?: string } }
}

describe("basicAuth()", () => {
  const config = { username: "ada", password: "pässword:1" }

  test("accepts any case for the scheme, UTF-8, and colons in the password", async () => {
    for (const scheme of ["Basic", "basic", "BASIC"]) {
      const out = await send(config, `${scheme} ${encode("ada:pässword:1")}`)
      expect(out).toMatchObject({ status: 200, body: { user: "ada" } })
    }
  })

  test.each([
    undefined,
    "Basic",
    "Basic ",
    "Basic !!!",
    `Bearer ${encode("ada:pässword:1")}`,
    `Basic ${encode("ada")}`,
    `Basic ${encode("ada:")}`,
    `Basic ${encode(":pässword:1")}`,
    `Basic ${encode("Ada:pässword:1")}`,
    `Basic ${encode("ada:pässword:1 ")}`,
    `Basic ${encode("__proto__:x")}`,
    `Basic ${encode("toString:x")}`,
  ])("refuses %p before the handler runs", async (header) => {
    expect(await send(config, header)).toMatchObject({ status: 401, reached: false })
  })

  test("verify() can refuse, and a crash in it doesn't let anyone in", async () => {
    const header = `Basic ${encode("ada:x")}`
    expect((await send({ verify: () => true }, header)).status).toBe(200)
    expect(await send({ verify: () => false }, header)).toMatchObject({
      status: 401,
      reached: false,
    })
    for (const verify of [
      () => {
        throw new Error("db down")
      },
      () => Promise.reject(new Error("db down")),
    ]) {
      expect(await send({ verify }, header)).toMatchObject({ status: 500, reached: false })
    }
  })

  test("the realm can't break out of its quotes", async () => {
    const res = await new Hyper()
      .use(basicAuth({ ...config, realm: 'a", evil="1\r\nx: y' }))
      .get("/", () => ({}))
      .fetch(new Request("http://local/"))
    expect(res.headers.get("www-authenticate")).toBe('Basic realm="a, evil=1x: y", charset="UTF-8"')
  })
})
