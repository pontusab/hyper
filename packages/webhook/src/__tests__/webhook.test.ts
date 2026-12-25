import { describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { Hyper, ok, route } from "@hyper/core"
import { verifyWebhookSignature, webhook } from "../index.ts"

describe("@hyper/webhook", () => {
  test("verifies Stripe signatures with timestamp tolerance & secret rotation", async () => {
    const now = 1_700_000_000
    const oldSecret = "whsec_old"
    const newSecret = "whsec_new"
    const body = JSON.stringify({ type: "invoice.paid" })

    const sign = (sec: string, ts: number): string =>
      `t=${ts},v1=${createHmac("sha256", sec).update(`${ts}.${body}`).digest("hex")}`

    const app = new Hyper()
      .use(
        webhook({
          path: "/stripe",
          provider: "stripe",
          secret: [newSecret, oldSecret],
          nowSec: () => now,
        }),
      )
      .post("/stripe", ({ ctx }) => ok({ event: ctx.webhook?.json<{ type: string }>().type }))

    const valid = await app.fetch(
      new Request("http://local/stripe", {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "stripe-signature": sign(oldSecret, now - 10),
        },
      }),
    )
    expect(valid.status).toBe(200)
    expect(await valid.json()).toEqual({ event: "invoice.paid" })

    const expired = await app.fetch(
      new Request("http://local/stripe", {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "stripe-signature": sign(newSecret, now - 600),
        },
      }),
    )
    expect(expired.status).toBe(401)
    expect(await expired.json()).toEqual({ error: "invalid_webhook", code: "timestamp_expired" })
  })

  test("verifies GitHub x-hub-signature-256", async () => {
    const secret = "gh_secret"
    const body = '{"action":"opened"}'
    const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`

    const app = new Hyper()
      .use(webhook({ path: "/gh", provider: "github", secret }))
      .post("/gh", ({ ctx }) => ok({ id: ctx.webhook?.id, text: ctx.webhook?.text }))

    const res = await app.fetch(
      new Request("http://local/gh", {
        method: "POST",
        body,
        headers: {
          "content-type": "application/json",
          "x-hub-signature-256": sig,
          "x-github-delivery": "del_1",
        },
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: "del_1", text: body })
  })

  test("verifies Slack and Standard Webhooks (Svix) signatures", async () => {
    const now = 1_700_000_000
    const slackSecret = "slack_signing_secret"
    const slackBody = "payload=hello"
    const slackSig = `v0=${createHmac("sha256", slackSecret).update(`v0:${now}:${slackBody}`).digest("hex")}`

    const slackApp = new Hyper()
      .use(
        webhook({
          path: "/slack",
          provider: "slack",
          secret: slackSecret,
          nowSec: () => now,
        }),
      )
      .post("/slack", ({ ctx }) => ok({ ok: ctx.webhook?.provider }))

    const sRes = await slackApp.fetch(
      new Request("http://local/slack", {
        method: "POST",
        body: slackBody,
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-slack-signature": slackSig,
          "x-slack-request-timestamp": String(now),
        },
      }),
    )
    expect(sRes.status).toBe(200)

    // Standard Webhooks / Svix
    const rawKey = Buffer.from("0123456789abcdef0123456789abcdef")
    const stdSecret = `whsec_${rawKey.toString("base64")}`
    const msgId = "msg_123"
    const stdBody = '{"ok":true}'
    const stdSig = `v1,${createHmac("sha256", rawKey).update(`${msgId}.${now}.${stdBody}`).digest("base64")}`

    const stdApp = new Hyper()
      .use(
        webhook({
          path: "/svix",
          provider: "standard",
          secret: stdSecret,
          nowSec: () => now,
        }),
      )
      .post("/svix", ({ ctx }) => ok({ id: ctx.webhook?.id }))

    const stdRes = await stdApp.fetch(
      new Request("http://local/svix", {
        method: "POST",
        body: stdBody,
        headers: {
          "content-type": "application/json",
          "webhook-id": msgId,
          "webhook-timestamp": String(now),
          "webhook-signature": stdSig,
        },
      }),
    )
    expect(stdRes.status).toBe(200)
    expect(await stdRes.json()).toEqual({ id: "msg_123" })
  })

  test("rejects tampered payloads before JSON parsing and validates secret at boot", async () => {
    expect(() => webhook({ secret: "" })).toThrow(/secret/)
    expect(() => webhook({ path: "/hook", secret: "" })).toThrow(/secret/)

    const app = new Hyper()
      .use(webhook({ path: "/hook", provider: "hmac", secret: "s", header: "x-sig" }))
      .post("/hook", () => ok({ ok: true }))

    const res = await app.fetch(
      new Request("http://local/hook", {
        method: "POST",
        body: "tampered",
        headers: { "x-sig": "deadbeef" },
      }),
    )
    expect(res.status).toBe(401)

    // Standalone verifier works on raw Uint8Array directly
    const raw = new TextEncoder().encode("hello")
    const goodSig = createHmac("sha256", "s").update(raw).digest("hex")
    expect(
      verifyWebhookSignature(new Headers({ "x-sig": goodSig }), raw, {
        provider: "hmac",
        secret: "s",
        header: "x-sig",
      }).ok,
    ).toBe(true)
  })
})

describe("@hyper/webhook hardening", () => {
  const secret = "a-long-enough-secret"
  const post = (path: string, body: string) =>
    new Request(`http://local${path}`, {
      method: "POST",
      body,
      headers: { "content-type": "application/json" },
    })

  test("a trailing slash in the config still guards the route", async () => {
    const app = new Hyper()
      .use(webhook({ path: "/hook/", secret }))
      .post("/hook", () => ok({ reached: true }))
    expect((await app.fetch(post("/hook", "{}"))).status).toBe(401)
  })

  test("limits the body before hashing it", async () => {
    const app = new Hyper()
      .use(webhook({ path: "/hook", secret, maxBytes: 16 }))
      .post("/hook", () => ok({}))
    expect((await app.fetch(post("/hook", JSON.stringify("x".repeat(64))))).status).toBe(413)
  })

  test("refuses empty secrets", () => {
    expect(() => webhook({ path: "/hook", secret: "" })).toThrow()
    expect(() => webhook({ path: "/hook", provider: "standard", secret: "whsec_" })).toThrow()
    expect(() => verifyWebhookSignature(new Headers(), new Uint8Array(0), { secret: "" })).toThrow(
      /secret/,
    )
    expect(() => verifyWebhookSignature(new Headers(), new Uint8Array(0), { secret: [] })).toThrow(
      /secret/,
    )
    expect(() =>
      verifyWebhookSignature(new Headers(), new Uint8Array(0), {
        provider: "standard",
        secret: "whsec_",
      }),
    ).toThrow(/secret/)
  })

  test("tags route middleware with @hyper/webhook", () => {
    const r = route
      .post("/hook")
      .use(webhook({ secret }))
      .handle(() => ({ ok: true }))
    expect(r.middlewareTags).toContain("@hyper/webhook")
  })

  test("does not bypass signature verification when another path segment contains invalid %XX encoding", async () => {
    let reached = false
    const app = new Hyper()
      .use(webhook({ path: (p) => p.startsWith("/webhooks/stripe/"), secret }))
      .post("/webhooks/:provider/:tenantId", ({ params }) => {
        reached = true
        return ok({ params })
      })

    const res = await app.fetch(post("/webhooks/%73tripe/%FF", '{"event":"fake"}'))
    expect(res.status).toBe(401)
    expect(reached).toBe(false)
  })
})
