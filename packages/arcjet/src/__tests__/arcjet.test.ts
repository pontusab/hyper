import { describe, expect, test } from "bun:test"
import type { ArcjetDecision } from "@arcjet/bun"
import { Hyper, route } from "@hyper/core"
import { type ArcjetClient, arcjet } from "../index.ts"

function fakeDecision(opts: {
  denied?: boolean
  errored?: boolean
  rateLimit?: { reset?: number }
  bot?: boolean
  email?: boolean
}): ArcjetDecision {
  return {
    isDenied: () => Boolean(opts.denied),
    isErrored: () => Boolean(opts.errored),
    isAllowed: () => !opts.denied && !opts.errored,
    reason: {
      isRateLimit: () => Boolean(opts.rateLimit),
      isBot: () => Boolean(opts.bot),
      isEmail: () => Boolean(opts.email),
      isShield: () => Boolean(opts.denied && !opts.rateLimit && !opts.bot && !opts.email),
      reset: opts.rateLimit?.reset,
    },
  } as unknown as ArcjetDecision
}

describe("@hyper/arcjet", () => {
  test("passes verified clientIp via ipSrc and preserves request body for POST handlers", async () => {
    let seenProps: Record<string, unknown> | undefined
    let seenHeaders: Headers | undefined
    const client: ArcjetClient<{ requested?: number }> = {
      async protect(req, props) {
        seenHeaders = req.headers
        seenProps = props
        return fakeDecision({})
      },
    }

    const app = new Hyper()
      .use(
        arcjet(client, {
          clientIp: { trustedHeader: "cf-connecting-ip" },
          props: () => ({ requested: 2 }),
        }),
      )
      .post("/submit", ({ body }) => ({ received: body }))

    const res = await app.fetch(
      new Request("http://localhost/submit", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "cf-connecting-ip": "203.0.113.10",
          "x-forwarded-for": "198.51.100.99",
        },
        body: JSON.stringify({ hello: "world" }),
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ received: { hello: "world" } })
    expect(seenProps).toEqual({ requested: 2, ipSrc: "203.0.113.10" })
    // Spoofable forwarding headers are stripped unconditionally even when ip !== null.
    expect(seenHeaders?.get("x-forwarded-for")).toBeNull()
    expect(seenHeaders?.get("cf-connecting-ip")).toBeNull()
  })

  test("prevents props() from injecting untrusted ipSrc when clientIp() is null and tags middleware", async () => {
    let seenProps: Record<string, unknown> | undefined
    const client: ArcjetClient<{ requested?: number; ipSrc?: string }> = {
      async protect(_req, props) {
        seenProps = props
        return fakeDecision({})
      },
    }

    const mw = arcjet(client, {
      props: () => ({ requested: 1, ipSrc: "198.51.100.55" }),
    })
    const tagged = route
      .get("/ok")
      .use(mw)
      .handle(() => ({ ok: true }))
    expect(tagged.middlewareTags).toContain("@hyper/arcjet")

    const app = new Hyper().use(mw).get("/ok", () => ({ ok: true }))
    const res = await app.fetch(new Request("http://localhost/ok"))
    expect(res.status).toBe(200)
    expect(seenProps).toEqual({ requested: 1 })
    expect(seenProps?.ipSrc).toBeUndefined()
  })

  test("strips spoofable forwarding headers when clientIp() cannot verify an address", async () => {
    let seenHeaders: Headers | undefined
    let seenProps: Record<string, unknown> | undefined
    const client: ArcjetClient = {
      async protect(req, props) {
        seenHeaders = req.headers
        seenProps = props
        return fakeDecision({})
      },
    }

    const app = new Hyper().use(arcjet(client)).get("/ok", () => ({ ok: true }))
    const res = await app.fetch(
      new Request("http://localhost/ok", {
        headers: {
          "x-forwarded-for": "1.2.3.4",
          "x-real-ip": "5.6.7.8",
          forwarded: "for=9.9.9.9",
          "cf-connecting-ip": "198.51.100.1",
          "true-client-ip": "198.51.100.2",
          "x-vercel-forwarded-for": "198.51.100.3",
          "fly-client-ip": "198.51.100.4",
        },
      }),
    )
    expect(res.status).toBe(200)
    expect(seenProps?.ipSrc).toBeUndefined()
    expect(seenHeaders?.get("x-forwarded-for")).toBeNull()
    expect(seenHeaders?.get("x-real-ip")).toBeNull()
    expect(seenHeaders?.get("forwarded")).toBeNull()
    expect(seenHeaders?.get("cf-connecting-ip")).toBeNull()
    expect(seenHeaders?.get("true-client-ip")).toBeNull()
    expect(seenHeaders?.get("x-vercel-forwarded-for")).toBeNull()
    expect(seenHeaders?.get("fly-client-ip")).toBeNull()
  })

  test("maps rate-limit, email, bot, shield denials, and failClosed errored decisions cleanly", async () => {
    let mode: "rate" | "email" | "bot" | "shield" | "error" = "rate"
    const client: ArcjetClient = {
      async protect() {
        if (mode === "rate") return fakeDecision({ denied: true, rateLimit: { reset: 42 } })
        if (mode === "email") return fakeDecision({ denied: true, email: true })
        if (mode === "bot") return fakeDecision({ denied: true, bot: true })
        if (mode === "shield") return fakeDecision({ denied: true })
        return fakeDecision({ errored: true })
      },
    }

    const app = new Hyper().use(arcjet(client)).get("/data", () => ({ ok: true }))

    const rRate = await app.fetch(new Request("http://localhost/data"))
    expect(rRate.status).toBe(429)
    expect(rRate.headers.get("retry-after")).toBe("42")

    mode = "email"
    const rEmail = await app.fetch(new Request("http://localhost/data"))
    expect(rEmail.status).toBe(400)
    expect((await rEmail.json()).error.code).toBe("invalid_email")

    mode = "bot"
    const rBot = await app.fetch(new Request("http://localhost/data"))
    expect(rBot.status).toBe(403)
    expect((await rBot.json()).error.code).toBe("bot_detected")

    mode = "shield"
    const rShield = await app.fetch(new Request("http://localhost/data"))
    expect(rShield.status).toBe(403)
    expect((await rShield.json()).error.code).toBe("forbidden")

    // Errored fails open by default
    mode = "error"
    expect((await app.fetch(new Request("http://localhost/data"))).status).toBe(200)

    // Errored fails closed with 503 when failClosed: true
    const closedApp = new Hyper()
      .use(arcjet(client, { failClosed: true }))
      .get("/data", () => ({ ok: true }))
    expect((await closedApp.fetch(new Request("http://localhost/data"))).status).toBe(503)
  })
})
