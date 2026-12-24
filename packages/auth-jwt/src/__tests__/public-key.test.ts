import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { type KeyObject, createHmac, generateKeyPairSync, sign } from "node:crypto"
import { Hyper, ok } from "@hyper/core"
import { type AuthJwtConfig, authJwt, compileJwksVerifier, compileJwtVerifier } from "../index.ts"

const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 })
const rsaOther = generateKeyPairSync("rsa", { modulusLength: 2048 })
const p256 = generateKeyPairSync("ec", { namedCurve: "P-256" })
const p384 = generateKeyPairSync("ec", { namedCurve: "P-384" })
const ed = generateKeyPairSync("ed25519")

const HASH: Record<string, string | null> = {
  RS256: "sha256",
  RS384: "sha384",
  RS512: "sha512",
  ES256: "sha256",
  ES384: "sha384",
  EdDSA: null,
}
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url")
const inAnHour = () => Math.floor(Date.now() / 1000) + 3600

function token(alg: string, key: KeyObject, claims: object = {}, kid?: string): string {
  const signed = `${b64({ alg, ...(kid && { kid }) })}.${b64({ sub: "u1", exp: inAnHour(), ...claims })}`
  const sig = sign(HASH[alg]!, Buffer.from(signed), { key, dsaEncoding: "ieee-p1363" })
  return `${signed}.${sig.toString("base64url")}`
}
const pem = (k: KeyObject) => k.export({ type: "spki", format: "pem" }) as string

async function call(config: AuthJwtConfig, jwt: string) {
  const app = new Hyper().use(authJwt(config)).get("/", ({ ctx }) => ok(ctx.user))
  const res = await app.fetch(
    new Request("http://local/", { headers: { authorization: `Bearer ${jwt}` } }),
  )
  return { status: res.status, body: (await res.json()) as Record<string, any> }
}

describe("publicKey", () => {
  test.each([
    ["RS256", rsa],
    ["RS384", rsa],
    ["RS512", rsa],
    ["ES256", p256],
    ["ES384", p384],
    ["EdDSA", ed],
  ] as const)("verifies %s", async (alg, pair) => {
    const good = token(alg, pair.privateKey)
    for (const publicKey of [
      pem(pair.publicKey),
      pair.publicKey,
      pair.publicKey.export({ format: "jwk" }) as never,
    ]) {
      expect(await call({ publicKey }, good)).toMatchObject({ status: 200, body: { sub: "u1" } })
    }
    const [h, , s] = good.split(".")
    const forged = `${h}.${b64({ sub: "admin", exp: inAnHour() })}.${s}`
    expect((await call({ publicKey: pem(pair.publicKey) }, forged)).body.code).toBe("bad_signature")
  })

  test("another key's signature is refused", async () => {
    const res = await call({ publicKey: pem(rsa.publicKey) }, token("RS256", rsaOther.privateKey))
    expect(res).toMatchObject({ status: 401, body: { code: "bad_signature" } })
  })

  test("a public key can't be used as an HMAC secret", async () => {
    const key = pem(rsa.publicKey)
    const signed = `${b64({ alg: "HS256" })}.${b64({ sub: "admin", exp: inAnHour() })}`
    const forged = `${signed}.${createHmac("sha256", key).update(signed).digest("base64url")}`
    expect((await call({ publicKey: key }, forged)).body.code).toBe("alg_not_allowed")
    expect(() => authJwt({ publicKey: key, algorithms: ["RS256", "HS256"] })).toThrow(/HS256/)
  })

  test("alg none, and an alg for another kind of key, are refused", async () => {
    const none = `${b64({ alg: "none" })}.${b64({ sub: "admin" })}.`
    const config = { publicKey: pem(rsa.publicKey) }
    expect((await call(config, none)).body.code).toBe("alg_not_allowed")
    expect((await call(config, token("ES256", p256.privateKey))).body.code).toBe("alg_not_allowed")
    const es384 = token("ES384", p384.privateKey)
    expect((await call({ publicKey: pem(p256.publicKey) }, es384)).status).toBe(401)
  })

  test("claims are still checked", async () => {
    const config = { publicKey: pem(rsa.publicKey), issuer: "me", audience: "api" }
    const t = (claims: object) => call(config, token("RS256", rsa.privateKey, claims))
    expect((await t({ iss: "me", aud: ["api"] })).status).toBe(200)
    expect((await t({ iss: "you", aud: "api" })).body.code).toBe("bad_issuer")
    expect((await t({ iss: "me", aud: "web" })).body.code).toBe("bad_audience")
    expect((await t({ iss: "me", aud: "api", exp: 1 })).body.code).toBe("expired")
  })

  test("bad configuration fails at startup", () => {
    const secret = "s".repeat(32)
    const publicKey = pem(rsa.publicKey)
    expect(() => authJwt({ secret, algorithms: ["RS256"] })).toThrow(/publicKey/)
    expect(() => compileJwtVerifier({ secret, publicKey })).toThrow(/not both/)
    expect(() => authJwt({ publicKey, jwksUrl: "https://x.test/jwks" })).toThrow(/only one/)
    expect(() => authJwt({ publicKey: "not a key" })).toThrow()
    expect(() => authJwt({})).toThrow(/minimum is 32/)
    const weak = generateKeyPairSync("rsa", { modulusLength: 1024 })
    expect(() => authJwt({ publicKey: weak.publicKey })).toThrow(/1024 bits/)
    const curve = generateKeyPairSync("ec", { namedCurve: "P-521" })
    expect(() => authJwt({ publicKey: curve.publicKey })).toThrow(/unsupported/)
  })
})

describe("jwksUrl", () => {
  const jwk = (k: KeyObject, kid?: string, extra: object = {}) => ({
    ...k.export({ format: "jwk" }),
    ...(kid && { kid }),
    ...extra,
  })
  const servers: { stop(force?: boolean): unknown }[] = []
  afterEach(() => {
    for (const s of servers.splice(0)) s.stop(true)
  })

  function provider(keys: object[]) {
    const state = { keys, hits: 0, status: 200 }
    const s = Bun.serve({
      port: 0,
      fetch: () => {
        state.hits++
        return Response.json({ keys: state.keys }, { status: state.status })
      },
    })
    servers.push(s)
    return Object.assign(state, { url: `http://localhost:${s.port}/jwks` })
  }

  test("picks the key by kid, and fetches once for concurrent requests", async () => {
    const p = provider([
      jwk(rsa.publicKey, "a"),
      jwk(p256.publicKey, "b"),
      jwk(rsaOther.publicKey, "enc", { use: "enc" }),
      { kty: "oct", k: "c2VjcmV0", kid: "oct" },
    ])
    const app = new Hyper().use(authJwt({ jwksUrl: p.url })).get("/", ({ ctx }) => ok(ctx.user))
    const get = async (jwt: string) =>
      (
        await app.fetch(
          new Request("http://local/", { headers: { authorization: `Bearer ${jwt}` } }),
        )
      ).status
    const jwts = [token("RS256", rsa.privateKey, {}, "a"), token("ES256", p256.privateKey, {}, "b")]
    expect(await Promise.all([...jwts, ...jwts].map(get))).toEqual([200, 200, 200, 200])
    expect(p.hits).toBe(1)
    // Right kid, wrong key. Then a key meant for encryption.
    expect(await get(token("RS256", rsaOther.privateKey, {}, "a"))).toBe(401)
    expect(await get(token("RS256", rsaOther.privateKey, {}, "enc"))).toBe(401)
  })

  test("made-up key IDs don't cause a fetch each", async () => {
    const p = provider([jwk(rsa.publicKey, "a")])
    const v = compileJwksVerifier({ jwksUrl: p.url })
    for (let i = 0; i < 20; i++) {
      const bad = async () => v.verify(token("RS256", rsa.privateKey, {}, `x${i}`))
      await expect(bad()).rejects.toMatchObject({ code: "unknown_key" })
    }
    expect(p.hits).toBe(1)
  })

  test("picks up a rotated key, and drops the old one", async () => {
    const p = provider([jwk(rsa.publicKey, "old")])
    const clock = spyOn(performance, "now")
    try {
      clock.mockReturnValue(0)
      const v = compileJwksVerifier({ jwksUrl: p.url })
      const old = token("RS256", rsa.privateKey, {}, "old")
      const fresh = token("RS256", rsaOther.privateKey, {}, "new")
      await v.verify(old)
      p.keys = [jwk(rsaOther.publicKey, "new")]
      clock.mockReturnValue(31_000)
      expect((await v.verify(fresh)).payload.sub).toBe("u1")
      await expect((async () => v.verify(old))()).rejects.toMatchObject({ code: "unknown_key" })
    } finally {
      clock.mockRestore()
    }
  })

  test("keeps working on cached keys while the provider is down", async () => {
    const p = provider([jwk(rsa.publicKey, "a")])
    const clock = spyOn(performance, "now")
    const logged = spyOn(console, "error").mockImplementation(() => {})
    try {
      clock.mockReturnValue(0)
      const v = compileJwksVerifier({ jwksUrl: p.url, jwksMaxAgeMs: 1000 })
      const jwt = token("RS256", rsa.privateKey, {}, "a")
      await v.verify(jwt)
      p.status = 500
      clock.mockReturnValue(60_000)
      expect((await v.verify(jwt)).payload.sub).toBe("u1")
      expect(p.hits).toBe(2)
      expect(logged).toHaveBeenCalledTimes(1)
    } finally {
      clock.mockRestore()
      logged.mockRestore()
    }
  })

  test("no keys at all is a 503, not a 401", async () => {
    const p = provider([])
    const logged = spyOn(console, "error").mockImplementation(() => {})
    const res = await call({ jwksUrl: p.url }, token("RS256", rsa.privateKey))
    expect(res).toMatchObject({ status: 503, body: { error: { code: "auth_unavailable" } } })
    logged.mockRestore()
  })

  test("a token without kid works only when one key fits", async () => {
    const one = provider([jwk(rsa.publicKey, "a"), jwk(p256.publicKey, "b")])
    const jwt = token("RS256", rsa.privateKey)
    expect((await call({ jwksUrl: one.url }, jwt)).status).toBe(200)
    const two = provider([jwk(rsa.publicKey, "a"), jwk(rsaOther.publicKey, "b")])
    expect((await call({ jwksUrl: two.url }, jwt)).body.code).toBe("unknown_key")
  })

  test("honors jwksMaxAgeMs < 30_000 when cached keys expire", async () => {
    const p = provider([jwk(rsa.publicKey, "old")])
    const clock = spyOn(performance, "now")
    try {
      clock.mockReturnValue(0)
      const v = compileJwksVerifier({ jwksUrl: p.url, jwksMaxAgeMs: 1_000 })
      const old = token("RS256", rsa.privateKey, {}, "old")
      const fresh = token("RS256", rsaOther.privateKey, {}, "new")
      await v.verify(old)
      expect(p.hits).toBe(1)

      // Rotate keys on the provider and advance past jwksMaxAgeMs (1s) while still inside
      // the 30s unknown-key cooldown.
      p.keys = [jwk(rsaOther.publicKey, "new")]
      clock.mockReturnValue(2_000)

      // Expired cache must refetch rather than silently trusting the revoked cached key.
      await expect((async () => v.verify(old))()).rejects.toMatchObject({ code: "unknown_key" })
      expect(p.hits).toBe(2)
      expect((await v.verify(fresh)).payload.sub).toBe("u1")
    } finally {
      clock.mockRestore()
    }
  })

  test("needs https, except on localhost", () => {
    expect(() => authJwt({ jwksUrl: "http://auth.example.com/jwks" })).toThrow(/https/)
    expect(() => authJwt({ jwksUrl: "http://localhost.evil.com/jwks" })).toThrow(/https/)
    expect(() => authJwt({ jwksUrl: "https://auth.example.com/jwks" })).not.toThrow()
  })
})
