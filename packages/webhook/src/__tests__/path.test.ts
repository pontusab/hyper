import { createHmac } from "node:crypto"
import { describe, expect, test } from "bun:test"
import { Hyper, ok } from "@hyper/core"
import { verifyWebhookSignature, webhook } from "../index.ts"

const secret = "shh"
const sign = (body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`

describe("webhook({ path })", () => {
  const app = (path: Parameters<typeof webhook>[0] extends infer _ ? any : never) =>
    new Hyper()
      .use(webhook({ path, provider: "github", secret }) as never)
      .post("/hooks/:name", ({ ctx, params }) =>
        ok({ name: (params as { name: string }).name, verified: ctx.webhook !== undefined }),
      ) as unknown as Hyper
  const send = (a: Hyper, path: string, headers: Record<string, string> = {}) =>
    a.fetch(new Request(`http://local${path}`, { method: "POST", body: "{}", headers }))

  test("an encoded path can't get around the check", async () => {
    for (const config of ["/hooks/stripe", (p: string) => p === "/hooks/stripe"]) {
      for (const path of ["/hooks/stripe", "/hooks/%73tripe", "/hooks/%73%74%72ipe"]) {
        expect((await send(app(config), path)).status, path).toBe(401)
        const ok = await send(app(config), path, { "x-hub-signature-256": sign("{}") })
        expect(await ok.json()).toEqual({ name: "stripe", verified: true })
      }
    }
  })

  test("other routes aren't affected", async () => {
    expect(await (await send(app("/hooks/stripe"), "/hooks/other")).json()).toEqual({
      name: "other",
      verified: false,
    })
    expect((await send(app("/hooks/stripe"), "/hooks/%E0%A4%A")).status).toBeLessThan(500)
  })

  test("a route pattern fails at startup, since it would verify nothing", () => {
    for (const path of ["/hooks/:name", "/hooks/*", ["/ok", "/hooks/:x"]]) {
      expect(() => app(path)).toThrow(/route patterns/)
    }
  })
})

describe("signatures", () => {
  const now = 1_700_000_000
  const body = new TextEncoder().encode('{"id":1}')
  const stripe = (t: number | string, sigs: string[]) =>
    new Headers({ "stripe-signature": [`t=${t}`, ...sigs.map((s) => `v1=${s}`)].join(",") })
  const mac = (t: number) => createHmac("sha256", secret).update(`${t}.`).update(body).digest("hex")
  const check = (h: Headers, extra = {}) =>
    verifyWebhookSignature(h, body, { provider: "stripe", secret, nowSec: () => now, ...extra })

  test("the timestamp is part of the signature and has to be recent, both ways", () => {
    expect(check(stripe(now, [mac(now)])).ok).toBe(true)
    expect(check(stripe(now - 300, [mac(now - 300)])).ok).toBe(true)
    expect(check(stripe(now - 301, [mac(now - 301)])).code).toBe("timestamp_expired")
    expect(check(stripe(now + 301, [mac(now + 301)])).code).toBe("timestamp_expired")
    expect(check(stripe(now, [mac(now - 10)])).code).toBe("invalid_signature")
    expect(check(stripe("soon", [mac(now)])).code).toBe("invalid_timestamp")
  })

  test("any one of several signatures or secrets may match", () => {
    expect(check(stripe(now, ["00", "zz", mac(now)])).ok).toBe(true)
    expect(check(stripe(now, [mac(now)]), { secret: ["new", secret] }).ok).toBe(true)
    expect(check(stripe(now, [mac(now)]), { secret: ["new"] }).ok).toBe(false)
    expect(check(stripe(now, [])).code).toBe("missing_signature")
    expect(check(new Headers()).code).toBe("missing_signature")
  })

  test("generic HMAC with its own header, prefix, and encoding", () => {
    const sig = createHmac("sha512", secret).update(body).digest("base64")
    const config = {
      provider: "hmac",
      secret,
      header: "x-sig",
      prefix: "v=",
      algorithm: "sha512",
      encoding: "base64",
    } as const
    const verify = (value: string) =>
      verifyWebhookSignature(new Headers({ "x-sig": value }), body, config).ok
    expect(verify(`v=${sig}`)).toBe(true)
    expect(verify(`v=${sig.slice(4)}`)).toBe(false)
    expect(verify("v=")).toBe(false)
  })

  test("route-level webhook middleware enforces maxBytes on rawBody routes", async () => {
    const a = new Hyper().post(
      "/hook",
      { rawBody: true, use: [webhook({ provider: "github", secret, maxBytes: 16 })] },
      ({ ctx }) => ok({ size: ctx.webhook?.rawBody.byteLength ?? 0 }),
    )
    const small = '{"ok":1}'
    expect(
      (
        await a.fetch(
          new Request("http://local/hook", {
            method: "POST",
            headers: { "x-hub-signature-256": sign(small) },
            body: small,
          }),
        )
      ).status,
    ).toBe(200)

    const oversized = "x".repeat(64)
    expect(
      (
        await a.fetch(
          new Request("http://local/hook", {
            method: "POST",
            headers: { "x-hub-signature-256": sign(oversized) },
            body: oversized,
          }),
        )
      ).status,
    ).toBe(413)
  })
})
