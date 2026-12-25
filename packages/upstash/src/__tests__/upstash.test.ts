import { describe, expect, test } from "bun:test"
import { cache } from "@hyper/cache"
import { Hyper } from "@hyper/core"
import { idempotency } from "@hyper/idempotency"
import { rateLimit } from "@hyper/rate-limit"
import {
  type UpstashRedisLike,
  qstash,
  upstashCacheStore,
  upstashIdempotencyStore,
  upstashRateLimitStore,
} from "../index.ts"

function base64Url(input: Uint8Array | string): string {
  return Buffer.from(input).toString("base64url")
}

/** Build a real QStash HS256 JWT signature compatible with `@upstash/qstash`'s `Receiver`. */
function signQStash(signingKey: string, url: string, body: string): string {
  const header = base64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }))
  const bodyHash = new Bun.CryptoHasher("sha256").update(body).digest("base64url")
  const now = Math.floor(Date.now() / 1000)
  const payload = base64Url(
    JSON.stringify({
      iss: "Upstash",
      sub: url,
      exp: now + 300,
      nbf: now - 5,
      iat: now,
      jti: `msg_${crypto.randomUUID()}`,
      body: bodyHash,
    }),
  )
  const data = `${header}.${payload}`
  const sig = new Bun.CryptoHasher("sha256", signingKey).update(data).digest("base64url")
  return `${data}.${sig}`
}

function fakeRedis(): UpstashRedisLike {
  const store = new Map<string, { value: unknown; expiresAt: number | null }>()
  const read = (key: string) => {
    const entry = store.get(key)
    if (!entry) return null
    if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
      store.delete(key)
      return null
    }
    return entry
  }
  return {
    async get<T = unknown>(key: string): Promise<T | null> {
      return (read(key)?.value as T) ?? null
    },
    async set(key: string, value: unknown, opts?: { px?: number; nx?: true }) {
      if (opts?.nx && read(key) !== null) return null
      store.set(key, {
        value,
        expiresAt: opts?.px !== undefined ? Date.now() + opts.px : null,
      })
      return "OK"
    },
    async del(...keys: string[]) {
      let n = 0
      for (const k of keys) if (store.delete(k)) n += 1
      return n
    },
    async pexpire(key: string, ms: number) {
      const entry = read(key)
      if (!entry) return 0
      entry.expiresAt = Date.now() + ms
      return 1
    },
  }
}

describe("@hyper/upstash qstash()", () => {
  const KEY_A = "sig_current_secret_key_1234567890"
  const KEY_B = "sig_next_rotated_key_0987654321"
  const ORIGIN = "https://api.example.com"

  test("verifies signature + public origin URL, parses JSON, and supports key rotation", async () => {
    const seen: Array<{ body: unknown; messageId: string | null; retried: number }> = []
    const app = new Hyper().use(
      qstash<{ readonly userId: string }>({
        path: "/jobs/welcome",
        origin: ORIGIN,
        currentSigningKey: KEY_A,
        nextSigningKey: KEY_B,
        handle({ body, messageId, retried }) {
          seen.push({ body, messageId, retried })
          return { processed: body.userId }
        },
      }),
    )

    const body = JSON.stringify({ userId: "u_42" })
    // Even if the internal request URL is http://localhost (behind a proxy), verification checks
    // against the configured public origin + path.
    const sig = signQStash(KEY_B, `${ORIGIN}/jobs/welcome?source=signup`, body)
    const res = await app.fetch(
      new Request("http://localhost/jobs/welcome?source=signup", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "upstash-signature": sig,
          "upstash-message-id": "msg_99",
          "upstash-retried": "2",
        },
        body,
      }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ processed: "u_42" })
    expect(seen).toEqual([{ body: { userId: "u_42" }, messageId: "msg_99", retried: 2 }])
  })

  test("rejects missing signature, tampered body, or signature minted for another endpoint", async () => {
    const app = new Hyper().use(
      qstash({
        path: "/jobs/welcome",
        origin: ORIGIN,
        currentSigningKey: KEY_A,
        handle: () => ({ ok: true }),
      }),
    )

    // Missing header
    expect(
      (
        await app.fetch(
          new Request("http://localhost/jobs/welcome", { method: "POST", body: "{}" }),
        )
      ).status,
    ).toBe(401)

    // Tampered body
    const sig = signQStash(KEY_A, `${ORIGIN}/jobs/welcome`, '{"a":1}')
    expect(
      (
        await app.fetch(
          new Request("http://localhost/jobs/welcome", {
            method: "POST",
            headers: { "upstash-signature": sig },
            body: '{"a":2}',
          }),
        )
      ).status,
    ).toBe(401)

    // Valid signature for a DIFFERENT endpoint on the same account -> rejected!
    const otherSig = signQStash(KEY_A, `${ORIGIN}/jobs/other`, '{"a":1}')
    expect(
      (
        await app.fetch(
          new Request("http://localhost/jobs/welcome", {
            method: "POST",
            headers: { "upstash-signature": otherSig },
            body: '{"a":1}',
          }),
        )
      ).status,
    ).toBe(401)
  })

  test("ignores QSTASH_DEV env var unless devMode: true is explicitly opted in", async () => {
    const prev = process.env.QSTASH_DEV
    process.env.QSTASH_DEV = "true"
    try {
      const app = new Hyper().use(
        qstash({
          path: "/jobs/secure",
          origin: ORIGIN,
          currentSigningKey: KEY_A,
          handle: () => ({ ok: true }),
        }),
      )
      // QStash local dev default signing key (publicly documented) must NOT pass when devMode defaults to false.
      const devKey = "sig_7kYjw48mhY7kAjqNGcy6cr29RJ6r"
      const body = '{"x":1}'
      const sig = signQStash(devKey, `${ORIGIN}/jobs/secure`, body)
      const res = await app.fetch(
        new Request("http://localhost/jobs/secure", {
          method: "POST",
          headers: { "upstash-signature": sig },
          body,
        }),
      )
      expect(res.status).toBe(401)
    } finally {
      if (prev === undefined) delete process.env.QSTASH_DEV
      else process.env.QSTASH_DEV = prev
    }
  })

  test("validates path, origin, and signing key at boot", () => {
    expect(() =>
      qstash({ path: "jobs/a", origin: ORIGIN, currentSigningKey: KEY_A, handle: () => {} }),
    ).toThrow(TypeError)
    expect(() =>
      qstash({ path: "/jobs/a", origin: "not-a-url", currentSigningKey: KEY_A, handle: () => {} }),
    ).toThrow(TypeError)
    expect(() =>
      qstash({ path: "/jobs/a", origin: ORIGIN, currentSigningKey: "short", handle: () => {} }),
    ).toThrow(TypeError)
    expect(() =>
      qstash({
        path: "/jobs/a",
        origin: ORIGIN,
        currentSigningKey: KEY_A,
        nextSigningKey: "",
        handle: () => {},
      }),
    ).toThrow(TypeError)
    expect(() =>
      qstash({
        path: "/jobs/a",
        origin: ORIGIN,
        currentSigningKey: KEY_A,
        nextSigningKey: "short",
        handle: () => {},
      }),
    ).toThrow(TypeError)
    expect(() =>
      qstash({
        path: "/jobs/a",
        origin: "http://api.example.com",
        currentSigningKey: KEY_A,
        handle: () => {},
      }),
    ).toThrow(TypeError)
    expect(() =>
      qstash({
        path: "/jobs/a",
        origin: "http://localhost.evil.com",
        currentSigningKey: KEY_A,
        handle: () => {},
      }),
    ).toThrow(TypeError)
    expect(() =>
      qstash({
        path: "/jobs/a",
        origin: "ftp://api.example.com",
        currentSigningKey: KEY_A,
        devMode: true,
        handle: () => {},
      }),
    ).toThrow(TypeError)

    // Localhost and devMode allow http:
    for (const localOrigin of [
      "http://localhost:3000",
      "http://127.0.0.1:3000",
      "http://[::1]:3000",
    ]) {
      expect(() =>
        qstash({
          path: "/jobs/a",
          origin: localOrigin,
          currentSigningKey: KEY_A,
          handle: () => {},
        }),
      ).not.toThrow()
    }
    expect(() =>
      qstash({
        path: "/jobs/a",
        origin: "http://api.example.com",
        currentSigningKey: KEY_A,
        devMode: true,
        handle: () => {},
      }),
    ).not.toThrow()
  })

  test("scheme-relative pathname cannot replace parsedOrigin in expectedUrl", async () => {
    let verifiedUrl: string | undefined
    const app = new Hyper().use(
      qstash({
        path: "//evil.com/jobs/welcome",
        origin: ORIGIN,
        currentSigningKey: KEY_A,
        receiver: {
          async verify(opts) {
            verifiedUrl = opts.url
            return true
          },
        },
        handle: () => ({ ok: true }),
      }),
    )

    const res = await app.fetch(
      new Request("http://localhost//evil.com/jobs/welcome?x=1", {
        method: "POST",
        headers: { "upstash-signature": "sig" },
        body: "{}",
      }),
    )
    expect(res.status).toBe(200)
    expect(verifiedUrl).toBe(`${ORIGIN}//evil.com/jobs/welcome?x=1`)
  })
})

describe("@hyper/upstash store adapters", () => {
  test("upstashRateLimitStore plugs directly into @hyper/rate-limit", async () => {
    let count = 0
    const fakeRl = {
      async limit() {
        count += 1
        return {
          success: count <= 1,
          remaining: Math.max(0, 1 - count),
          reset: Date.now() + 10_000,
        }
      },
    }

    const app = new Hyper()
      .use(rateLimit({ limit: 1, window: "10s", store: upstashRateLimitStore(fakeRl) }))
      .get("/ping", () => ({ ok: true }))

    const r1 = await app.fetch(new Request("http://localhost/ping"))
    expect(r1.status).toBe(200)
    expect(r1.headers.get("ratelimit-remaining")).toBe("0")

    const r2 = await app.fetch(new Request("http://localhost/ping"))
    expect(r2.status).toBe(429)
  })

  test("upstashCacheStore plugs directly into @hyper/cache", async () => {
    const redis = fakeRedis()
    let hits = 0
    const app = new Hyper()
      .use(cache({ maxAge: 60, store: upstashCacheStore(redis) }))
      .get("/items", () => {
        hits += 1
        return { hits }
      })

    const r1 = await app.fetch(new Request("http://localhost/items"))
    expect(r1.headers.get("x-cache")).toBe("miss")
    expect(await r1.json()).toEqual({ hits: 1 })

    const r2 = await app.fetch(new Request("http://localhost/items"))
    expect(r2.headers.get("x-cache")).toBe("fresh")
    expect(await r2.json()).toEqual({ hits: 1 })
    expect(hits).toBe(1)
  })

  test("upstashIdempotencyStore plugs directly into @hyper/idempotency", async () => {
    const redis = fakeRedis()
    let runs = 0
    const app = new Hyper()
      .use(idempotency({ store: upstashIdempotencyStore(redis) }))
      .post("/orders", () => {
        runs += 1
        return { order: runs }
      })

    const r1 = await app.fetch(
      new Request("http://localhost/orders", {
        method: "POST",
        headers: {
          authorization: "Bearer u_1",
          "idempotency-key": "k_1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ amount: 500 }),
      }),
    )
    expect(r1.status).toBe(200)
    expect(await r1.json()).toEqual({ order: 1 })

    const r2 = await app.fetch(
      new Request("http://localhost/orders", {
        method: "POST",
        headers: {
          authorization: "Bearer u_1",
          "idempotency-key": "k_1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ amount: 500 }),
      }),
    )
    expect(r2.status).toBe(200)
    expect(r2.headers.get("idempotent-replayed")).toBe("true")
    expect(await r2.json()).toEqual({ order: 1 })
    expect(runs).toBe(1)
  })

  test("qstash() honors explicit currentSigningKey when nextSigningKey is omitted even if ambient QSTASH_* env vars are set", async () => {
    const origin = "https://api.example.com"
    const explicitKey = "sig_explicit_key_1234567890abcdef"
    const prevCur = process.env.QSTASH_CURRENT_SIGNING_KEY
    const prevNext = process.env.QSTASH_NEXT_SIGNING_KEY
    process.env.QSTASH_CURRENT_SIGNING_KEY = "sig_ambient_attacker_key_1234567890"
    process.env.QSTASH_NEXT_SIGNING_KEY = "sig_ambient_next_key_12345678901234"
    try {
      const app = new Hyper().use(
        qstash({
          path: "/jobs/explicit",
          origin,
          currentSigningKey: explicitKey,
          handle: () => ({ ok: true }),
        }),
      )
      const body = '{"x":1}'
      const validSig = signQStash(explicitKey, `${origin}/jobs/explicit`, body)
      const ambientSig = signQStash(
        "sig_ambient_attacker_key_1234567890",
        `${origin}/jobs/explicit`,
        body,
      )

      const okRes = await app.fetch(
        new Request("http://localhost/jobs/explicit", {
          method: "POST",
          headers: { "upstash-signature": validSig },
          body,
        }),
      )
      expect(okRes.status).toBe(200)

      const forgedRes = await app.fetch(
        new Request("http://localhost/jobs/explicit", {
          method: "POST",
          headers: { "upstash-signature": ambientSig },
          body,
        }),
      )
      expect(forgedRes.status).toBe(401)
    } finally {
      if (prevCur === undefined) delete process.env.QSTASH_CURRENT_SIGNING_KEY
      else process.env.QSTASH_CURRENT_SIGNING_KEY = prevCur
      if (prevNext === undefined) delete process.env.QSTASH_NEXT_SIGNING_KEY
      else process.env.QSTASH_NEXT_SIGNING_KEY = prevNext
    }
  })

  test("upstashIdempotencyStore enforces lock owner tokens on unlock() and renew()", async () => {
    const redis = fakeRedis()
    const store = upstashIdempotencyStore(redis)

    expect(await store.lock("k1", 5_000, "owner-1")).toBe(true)
    expect(await store.lock("k1", 5_000, "owner-2")).toBe(false)

    // Wrong owner cannot unlock or steal the active lock.
    await store.unlock("k1", "owner-2")
    expect(await store.lock("k1", 5_000, "owner-3")).toBe(false)

    // Correct owner releases the lock.
    await store.unlock("k1", "owner-1")
    expect(await store.lock("k1", 5_000, "owner-2")).toBe(true)
  })
})
