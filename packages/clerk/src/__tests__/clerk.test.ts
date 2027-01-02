import { describe, expect, test } from "bun:test"
import { generateKeyPairSync, sign } from "node:crypto"
import { createClerkClient } from "@clerk/backend"
import { Hyper } from "@hyper/core"
import { type ClerkAuthenticator, type ClerkConfig, clerk, requireSession } from "../index.ts"

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 })
const other = generateKeyPairSync("rsa", { modulusLength: 2048 })
const jwtKey = keys.publicKey.export({ type: "spki", format: "pem" }).toString()
const client = createClerkClient({
  secretKey: "sk_test_unused",
  publishableKey: `pk_test_${Buffer.from("example.clerk.accounts.dev$").toString("base64")}`,
  telemetry: { disabled: true },
})

// Clerk marks session tokens with this, and refuses other kinds, such as OAuth tokens.
const SESSION = "cl_B7d4PD111AAA"

function token(claims: Record<string, unknown> = {}, key = keys.privateKey, cat?: string): string {
  const now = Math.floor(Date.now() / 1000)
  const part = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url")
  const input = `${part({ alg: "RS256", typ: "JWT", kid: "k1", cat: cat ?? SESSION })}.${part({
    iss: "https://example.clerk.accounts.dev",
    sub: "user_ada",
    sid: "sess_1",
    azp: "https://example.com",
    iat: now - 5,
    nbf: now - 5,
    exp: now + 60,
    ...claims,
  })}`
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")}`
}

// Clerk marks OAuth access tokens with this header type (RFC 9068), and refuses other kinds.
const OAUTH = "at+jwt"

function oauthToken(claims: Record<string, unknown> = {}, key = keys.privateKey): string {
  const now = Math.floor(Date.now() / 1000)
  const part = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString("base64url")
  const input = `${part({ alg: "RS256", typ: OAUTH, kid: "k1" })}.${part({
    iss: "https://example.clerk.accounts.dev",
    sub: "user_ada",
    client_id: "oauthapp_allowed",
    aud: "https://api.example.com",
    iat: now - 5,
    nbf: now - 5,
    exp: now + 60,
    ...claims,
  })}`
  return `${input}.${sign("RSA-SHA256", Buffer.from(input), key).toString("base64url")}`
}

const app = new Hyper()
  .use(clerk(client, { authorizedParties: ["https://example.com"], jwtKey }))
  .use(requireSession())
  .get("/me", async ({ ctx }) => ({ id: (await ctx.auth.require()).userId }))
  .post("/me", async ({ ctx, body }) => ({ id: (await ctx.auth.require()).userId, body }))

function request(bearer?: string, init: RequestInit = {}, path = "/me"): Request {
  return new Request(`http://local${path}`, {
    ...init,
    headers: {
      "content-type": "application/json",
      ...(bearer && { authorization: `Bearer ${bearer}` }),
    },
  })
}

const call = (bearer?: string, init: RequestInit = {}) => app.fetch(request(bearer, init))

type SeenOptions = Array<Parameters<ClerkAuthenticator["authenticateRequest"]>[1]>

/** A `ClerkClient` stand-in that records the options of every `authenticateRequest` call. */
function recordingClient(seen: SeenOptions): ClerkAuthenticator {
  return {
    authenticateRequest: (req: Request, opts?: SeenOptions[number]) => {
      seen.push(opts)
      return client.authenticateRequest(req, opts)
    },
  }
}

function oauthApp(authenticator: ClerkAuthenticator, config: ClerkConfig) {
  return new Hyper().use(clerk(authenticator, config)).get("/me", async ({ ctx }) => {
    const session = await ctx.auth.require()
    return {
      id: session.userId,
      tokenType: session.tokenType,
      clientId: session.tokenType === "oauth_token" ? session.clientId : null,
    }
  })
}

describe("@hyper/clerk", () => {
  test("accepts a valid session token, also after the body was read", async () => {
    expect(await (await call(token())).json()).toEqual({ id: "user_ada" })
    const post = await call(token(), { method: "POST", body: '{"a":1}' })
    expect(await post.json()).toEqual({ id: "user_ada", body: { a: 1 } })
  })

  test("rejects missing, expired, forged, and other sites' tokens", async () => {
    const past = Math.floor(Date.now() / 1000) - 600
    for (const bad of [
      undefined,
      "not-a-token",
      token({ iat: past, nbf: past, exp: past + 60 }),
      token({}, other.privateKey),
      token({ azp: "https://evil.example.com" }),
      token({}, keys.privateKey, "cl_B7d4PD333AAA"),
    ]) {
      expect((await call(bad)).status).toBe(401)
    }
  })

  test("a pending session, such as one without its required two-factor setup, is signed out", async () => {
    expect((await call(token({ sts: "active" }))).status).toBe(200)
    expect((await call(token({ sts: "pending" }))).status).toBe(401)
  })

  test("preserves the HTTP method when calling authenticateRequest", async () => {
    let seenMethod = ""
    const spy = {
      authenticateRequest: async (
        req: Request,
        opts?: Parameters<typeof client.authenticateRequest>[1],
      ) => {
        seenMethod = req.method
        return client.authenticateRequest(req, opts)
      },
    }
    const spyApp = new Hyper()
      .use(clerk(spy, { authorizedParties: ["https://example.com"], jwtKey }))
      .post("/me", async ({ ctx }) => ({ id: (await ctx.auth.require()).userId }))
    const res = await spyApp.fetch(
      new Request("http://local/me", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token()}` },
        body: "{}",
      }),
    )
    expect(res.status).toBe(200)
    expect(seenMethod).toBe("POST")
  })

  test("requires authorizedParties", () => {
    expect(() => clerk(client, { authorizedParties: [] })).toThrow("authorizedParties")
    expect(() => clerk(client, { authorizedParties: [""] })).toThrow("authorizedParties")
    expect(() => clerk(client, {} as never)).toThrow("authorizedParties")
  })
})

describe("@hyper/clerk OAuth access tokens", () => {
  const config = {
    authorizedParties: ["https://example.com"],
    jwtKey,
    oauthClientIds: ["oauthapp_allowed"],
    oauthAudience: "https://api.example.com",
  }

  test("accepts a token from a listed app, without authorized parties", async () => {
    const seen: SeenOptions = []
    const oauth = oauthApp(recordingClient(seen), config)

    const res = await oauth.fetch(request(oauthToken()))
    expect(await res.json()).toEqual({
      id: "user_ada",
      tokenType: "oauth_token",
      clientId: "oauthapp_allowed",
    })
    expect(seen.map((opts) => opts?.acceptsToken)).toEqual(["oauth_token"])
    expect(seen[0]?.authorizedParties).toBeUndefined()
    expect(seen[0]?.audience).toBe("https://api.example.com")
    expect(seen[0]?.jwtKey).toBe(jwtKey)
  })

  test("rejects an OAuth token issued to another app, without falling back to the session token", async () => {
    const seen: SeenOptions = []
    const oauth = oauthApp(recordingClient(seen), config)

    const res = await oauth.fetch(request(oauthToken({ client_id: "oauthapp_other" })))
    expect(res.status).toBe(401)
    expect(seen.map((opts) => opts?.acceptsToken)).toEqual(["oauth_token"])
  })

  test("rejects an OAuth token without a user", async () => {
    const oauth = oauthApp(client, config)

    for (const claims of [{ sub: "" }, { sub: undefined }, { sub: "mch_not_a_user" }]) {
      expect((await oauth.fetch(request(oauthToken(claims)))).status).toBe(401)
    }
  })

  test("still accepts session tokens, and enforces authorized parties", async () => {
    const seen: SeenOptions = []
    const oauth = oauthApp(recordingClient(seen), config)

    const res = await oauth.fetch(request(token()))
    expect(await res.json()).toEqual({ id: "user_ada", tokenType: "session_token", clientId: null })
    expect(seen.map((opts) => opts?.acceptsToken)).toEqual(["oauth_token", "session_token"])
    expect(seen[1]?.authorizedParties).toEqual(["https://example.com"])

    expect((await oauth.fetch(request(token({ azp: "https://evil.example.com" })))).status).toBe(
      401,
    )
    expect((await oauth.fetch(request(token({}, other.privateKey)))).status).toBe(401)
  })

  test("rejects OAuth tokens when oauthClientIds is not configured", async () => {
    expect((await call(oauthToken())).status).toBe(401)
  })

  test("requires oauthClientIds to be non-empty when set", () => {
    expect(() =>
      clerk(client, {
        authorizedParties: ["https://example.com"],
        oauthClientIds: [],
        oauthAudience: "https://api.example.com",
      }),
    ).toThrow(TypeError)
    expect(() =>
      clerk(client, {
        authorizedParties: ["https://example.com"],
        oauthClientIds: [""],
        oauthAudience: "https://api.example.com",
      }),
    ).toThrow("oauthClientIds")
  })

  test("forwards oauthAudience as the audience of the OAuth check", async () => {
    const seen: SeenOptions = []
    const oauth = oauthApp(recordingClient(seen), {
      ...config,
      oauthAudience: "https://api.example.com",
    })

    expect((await oauth.fetch(request(oauthToken()))).status).toBe(200)
    expect(seen[0]?.audience).toBe("https://api.example.com")

    expect(
      (await oauth.fetch(request(oauthToken({ aud: "https://other.example.com" })))).status,
    ).toBe(401)
  })

  test("accepts a list of oauthAudience values", async () => {
    const seen: SeenOptions = []
    const oauth = oauthApp(recordingClient(seen), {
      ...config,
      oauthAudience: ["https://api.example.com", "https://other.example.com"],
    })

    expect(
      (await oauth.fetch(request(oauthToken({ aud: "https://other.example.com" })))).status,
    ).toBe(200)
    expect(seen[0]?.audience).toEqual(["https://api.example.com", "https://other.example.com"])
  })

  test("reads a lowercase bearer header, and only a single token", async () => {
    const oauth = oauthApp(client, config)

    const lower = await oauth.fetch(
      new Request("http://local/me", {
        headers: { authorization: `bearer ${oauthToken()}` },
      }),
    )
    expect(await lower.json()).toEqual({
      id: "user_ada",
      tokenType: "oauth_token",
      clientId: "oauthapp_allowed",
    })

    for (const header of [`Bearer ${oauthToken()} extra`, "bearer ", "Basic dXNlcjpwYXNz"]) {
      const res = await oauth.fetch(
        new Request("http://local/me", { headers: { authorization: header } }),
      )
      expect(res.status).toBe(401)
    }
  })

  test("does not fall back to the session token for an authenticated OAuth token without a user", async () => {
    const seen: SeenOptions = []
    const oauth = oauthApp(recordingClient(seen), config)

    expect((await oauth.fetch(request(oauthToken({ sub: "" })))).status).toBe(401)
    expect(seen.map((opts) => opts?.acceptsToken)).toEqual(["oauth_token"])
  })

  test("keeps policies on one client isolated across mounted sub-apps", async () => {
    const me = async ({
      ctx,
    }: {
      ctx: { auth: { require: () => Promise<{ userId: string }> } }
    }) => ({
      id: (await ctx.auth.require()).userId,
    })

    const strict = new Hyper()
      .use(clerk(client, { authorizedParties: ["https://example.com"], jwtKey }))
      .get("/status", me)

    const other = new Hyper()
      .use(
        clerk(client, {
          authorizedParties: ["https://example.com"],
          jwtKey,
          oauthClientIds: ["oauthapp_other"],
          oauthAudience: "https://api.example.com",
        }),
      )
      .get("/status", me)

    const root = new Hyper()
      .use(
        clerk(client, {
          authorizedParties: ["https://example.com"],
          jwtKey,
          oauthClientIds: ["oauthapp_allowed"],
          oauthAudience: "https://api.example.com",
        }),
      )
      .use("/strict", strict)
      .use("/other", other)
      .get("/me", me)

    expect((await root.fetch(request(oauthToken()))).status).toBe(200)
    expect((await root.fetch(request(oauthToken(), {}, "/strict/status"))).status).toBe(401)
    expect((await root.fetch(request(oauthToken(), {}, "/other/status"))).status).toBe(401)
    expect(
      (await root.fetch(request(oauthToken({ client_id: "oauthapp_other" }), {}, "/other/status")))
        .status,
    ).toBe(200)

    expect((await strict.fetch(request(token(), {}, "/status"))).status).toBe(200)
    expect((await root.fetch(request(token(), {}, "/strict/status"))).status).toBe(200)
  })

  test("trims client IDs and audiences, and refuses blank ones at boot", async () => {
    const seen: SeenOptions = []
    const oauth = oauthApp(recordingClient(seen), {
      authorizedParties: ["https://example.com"],
      jwtKey,
      oauthClientIds: [" oauthapp_allowed "],
      oauthAudience: " https://api.example.com ",
    })

    expect((await oauth.fetch(request(oauthToken()))).status).toBe(200)
    expect(seen[0]?.audience).toBe("https://api.example.com")

    const boot = {
      authorizedParties: ["https://example.com"],
      oauthClientIds: ["oauthapp_allowed"],
      oauthAudience: "https://api.example.com",
    }
    expect(() => clerk(client, { ...boot, oauthClientIds: ["  "] })).toThrow("oauthClientIds")
    // A JavaScript caller can pass something that is not a string at all.
    const untypedIds: readonly string[] = JSON.parse('["oauthapp_allowed", 7]')
    expect(() => clerk(client, { ...boot, oauthClientIds: untypedIds })).toThrow("oauthClientIds")
  })

  test("requires oauthAudience to be set with oauthClientIds, and to be non-empty", () => {
    const parties = ["https://example.com"]

    expect(() =>
      clerk(client, { authorizedParties: parties, oauthAudience: "https://api.example.com" }),
    ).toThrow("oauthClientIds")
    expect(() =>
      clerk(client, {
        authorizedParties: parties,
        oauthClientIds: ["oauthapp_allowed"],
      }),
    ).toThrow("oauthAudience")
    expect(() =>
      clerk(client, {
        authorizedParties: parties,
        oauthClientIds: ["oauthapp_allowed"],
        oauthAudience: "",
      }),
    ).toThrow("oauthAudience")
    expect(() =>
      clerk(client, {
        authorizedParties: parties,
        oauthClientIds: ["oauthapp_allowed"],
        oauthAudience: "   ",
      }),
    ).toThrow("oauthAudience")
    expect(() =>
      clerk(client, {
        authorizedParties: parties,
        oauthClientIds: ["oauthapp_allowed"],
        oauthAudience: [],
      }),
    ).toThrow("oauthAudience")
    expect(() =>
      clerk(client, {
        authorizedParties: parties,
        oauthClientIds: ["oauthapp_allowed"],
        oauthAudience: ["https://api.example.com", " "],
      }),
    ).toThrow("oauthAudience")
  })
})
