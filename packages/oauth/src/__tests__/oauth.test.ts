import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { createHash, createSign, generateKeyPairSync } from "node:crypto"
import { Hyper } from "@hyper/core"
import { memorySessions, session } from "@hyper/session"
import { github, oauth, oidc, requireSession, sanitizeReturnTo } from "../index.ts"

const SECRET = "hyper-oauth-test-secret-at-least-32-bytes-long!"
const CLIENT_ID = "client_test_123"
const CLIENT_SECRET = "GOCSPX-test_secret.with-special-chars"

function signRs256(
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
  kid: string,
  payload: Record<string, unknown>,
): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString(
    "base64url",
  )
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url")
  const sig = createSign("RSA-SHA256")
    .update(`${header}.${body}`)
    .sign(privateKey)
    .toString("base64url")
  return `${header}.${body}.${sig}`
}

function extractCookies(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0]!)
    .filter((c) => !c.endsWith("="))
    .join("; ")
}

function cookiePair(res: Response, name: string): string | undefined {
  return res.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))
}

describe("@hyper/oauth", () => {
  const goodKeys = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const rogueKeys = generateKeyPairSync("rsa", { modulusLength: 2048 })
  const goodJwk = {
    ...(goodKeys.publicKey.export({ format: "jwk" }) as Record<string, unknown>),
    kid: "key-1",
    use: "sig",
    alg: "RS256",
  }

  let idpServer: ReturnType<typeof Bun.serve>
  let idpUrl: string

  // Mutable behavior knobs for the mock OIDC provider per test.
  let issuedCode: {
    challenge: string
    nonce: string
    redirectUri: string
    sub: string
    email: string
    overrideIdToken?: string
  } | null = null

  beforeAll(() => {
    idpServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/.well-known/openid-configuration") {
          return Response.json({
            issuer: idpUrl,
            authorization_endpoint: `${idpUrl}/authorize`,
            token_endpoint: `${idpUrl}/token`,
            jwks_uri: `${idpUrl}/.well-known/jwks.json`,
            userinfo_endpoint: `${idpUrl}/userinfo`,
          })
        }
        if (url.pathname === "/.well-known/jwks.json") {
          return Response.json({ keys: [goodJwk] })
        }
        if (url.pathname === "/token" && req.method === "POST") {
          const form = new URLSearchParams(await req.text())
          if (form.get("client_id") !== CLIENT_ID || form.get("client_secret") !== CLIENT_SECRET) {
            return Response.json({ error: "invalid_client" }, { status: 401 })
          }
          if (!issuedCode || form.get("code") !== "valid_code") {
            return Response.json({ error: "invalid_grant" }, { status: 400 })
          }
          const verifier = form.get("code_verifier") ?? ""
          const computed = createHash("sha256").update(verifier, "ascii").digest("base64url")
          if (computed !== issuedCode.challenge) {
            return Response.json(
              { error: "invalid_grant", error_description: "pkce mismatch" },
              { status: 400 },
            )
          }
          const now = Math.floor(Date.now() / 1000)
          const idToken =
            issuedCode.overrideIdToken ??
            signRs256(goodKeys.privateKey, "key-1", {
              iss: idpUrl,
              aud: CLIENT_ID,
              sub: issuedCode.sub,
              email: issuedCode.email,
              email_verified: true,
              name: "Ada Lovelace",
              nonce: issuedCode.nonce,
              iat: now,
              exp: now + 300,
            })
          return Response.json({
            access_token: "at_live_123",
            token_type: "Bearer",
            expires_in: 3600,
            id_token: idToken,
          })
        }
        return new Response("not found", { status: 404 })
      },
    })
    idpUrl = `http://127.0.0.1:${idpServer.port}`
  })

  afterAll(() => {
    idpServer.stop(true)
  })

  function buildApp(opts?: { successRedirect?: string }) {
    const store = memorySessions()
    const auth = oauth({
      providers: [
        oidc({
          id: "acme",
          issuer: idpUrl,
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
        }),
      ],
      redirectBase: "http://localhost:3000",
      cookieSecret: SECRET,
      ...(opts?.successRedirect && { successRedirect: opts.successRedirect }),
      onSignIn: ({ provider, profile }) => ({
        id: `${provider}:${profile.sub}`,
        email: profile.email ?? "",
        name: profile.name ?? "",
      }),
    })

    const app = new Hyper()
      .use(session({ secret: SECRET, store, secure: false }))
      .use(auth)
      .get("/pre-login", ({ ctx }) => {
        ctx.session?.set("theme", "dark")
        return { ok: true }
      })
      .get("/me", { use: [requireSession()] }, async ({ ctx }) => {
        const user = await ctx.auth.require()
        return { user }
      })

    return { app, auth }
  }

  test("boot validation refuses short secrets and non-HTTPS URLs", () => {
    const provider = oidc({
      id: "acme",
      issuer: "https://idp.example.com",
      clientId: CLIENT_ID,
    })

    expect(() =>
      oauth({
        providers: [provider],
        redirectBase: "https://app.example.com",
        cookieSecret: "short",
        onSignIn: ({ profile }) => ({ id: profile.sub }),
      }),
    ).toThrow(/minimum is 32/)

    expect(() =>
      oauth({
        providers: [provider],
        redirectBase: "http://app.example.com",
        cookieSecret: SECRET,
        onSignIn: ({ profile }) => ({ id: profile.sub }),
      }),
    ).toThrow(/must use https/)

    expect(() =>
      oidc({
        id: "bad",
        issuer: "http://idp.example.com",
        clientId: CLIENT_ID,
      }),
    ).toThrow(/must use https/)
  })

  test("sanitizeReturnTo blocks open redirects", () => {
    expect(sanitizeReturnTo("/dashboard?tab=1", "/")).toBe("/dashboard?tab=1")
    expect(sanitizeReturnTo("//evil.com/phish", "/")).toBe("/")
    expect(sanitizeReturnTo("/\\evil.com", "/")).toBe("/")
    expect(sanitizeReturnTo("/foo\\bar", "/")).toBe("/")
    expect(sanitizeReturnTo("https://evil.com", "/")).toBe("/")
    expect(sanitizeReturnTo("javascript:alert(1)", "/")).toBe("/")
    expect(sanitizeReturnTo("/ok\r\nSet-Cookie: x=1", "/")).toBe("/")
    expect(sanitizeReturnTo("/ok\x0bvertical", "/")).toBe("/")
    expect(sanitizeReturnTo("/ok\x7fdel", "/")).toBe("/")
  })

  test("full OIDC login flow verifies PKCE + JWKS + nonce, rotates session ID, wires ctx.auth, and logs out", async () => {
    const { app } = buildApp()

    // 1. Seed a pre-login session to verify session ID rotates on login (session fixation defense).
    const preRes = await app.fetch(new Request("http://localhost:3000/pre-login"))
    const preSid = cookiePair(preRes, "hyper.sid")!
    expect(preSid).toBeDefined()

    // 2. Start OAuth login with a safe returnTo.
    const loginRes = await app.fetch(
      new Request("http://localhost:3000/auth/acme?returnTo=%2Fbilling", {
        headers: { cookie: preSid.split(";")[0]! },
      }),
    )
    expect(loginRes.status).toBe(302)
    const location = new URL(loginRes.headers.get("location")!)
    expect(location.origin).toBe(idpUrl)
    expect(location.searchParams.get("code_challenge_method")).toBe("S256")
    expect(location.searchParams.get("code_challenge")).toBeTruthy()
    expect(location.searchParams.get("state")).toBeTruthy()
    expect(location.searchParams.get("nonce")).toBeTruthy()

    const txCookie = cookiePair(loginRes, "hyper.oauth")!
    expect(txCookie).toContain("HttpOnly")
    expect(txCookie).toContain("SameSite=Lax")

    issuedCode = {
      challenge: location.searchParams.get("code_challenge")!,
      nonce: location.searchParams.get("nonce")!,
      redirectUri: location.searchParams.get("redirect_uri")!,
      sub: "user_42",
      email: "ada@example.com",
    }

    // 3. Complete callback with valid code & state.
    const cbRes = await app.fetch(
      new Request(
        `http://localhost:3000/auth/acme/callback?code=valid_code&state=${encodeURIComponent(location.searchParams.get("state")!)}&iss=${encodeURIComponent(idpUrl)}`,
        {
          headers: {
            cookie: `${preSid.split(";")[0]!}; ${txCookie.split(";")[0]!}`,
          },
        },
      ),
    )
    expect(cbRes.status).toBe(302)
    expect(cbRes.headers.get("location")).toBe("/billing")
    // Transaction cookie MUST be cleared on callback.
    expect(cookiePair(cbRes, "hyper.oauth")).toContain("Max-Age=0")

    // Session ID MUST have rotated!
    const postSid = cookiePair(cbRes, "hyper.sid")!
    expect(postSid).toBeDefined()
    expect(postSid.split(";")[0]).not.toBe(preSid.split(";")[0])

    // 4. Protected route works via ctx.auth & requireSession().
    const meRes = await app.fetch(
      new Request("http://localhost:3000/me", {
        headers: { cookie: extractCookies(cbRes) },
      }),
    )
    expect(meRes.status).toBe(200)
    expect(await meRes.json()).toEqual({
      user: { id: "acme:user_42", email: "ada@example.com", name: "Ada Lovelace" },
    })

    // 5. Unauthenticated request returns 401.
    const anonRes = await app.fetch(new Request("http://localhost:3000/me"))
    expect(anonRes.status).toBe(401)

    // 6. Logout destroys session.
    const logoutRes = await app.fetch(
      new Request("http://localhost:3000/auth/logout", {
        method: "POST",
        headers: { cookie: extractCookies(cbRes) },
      }),
    )
    expect(logoutRes.status).toBe(204)
    const afterLogout = await app.fetch(
      new Request("http://localhost:3000/me", {
        headers: { cookie: extractCookies(cbRes) },
      }),
    )
    expect(afterLogout.status).toBe(401)
  })

  test("rejects wrong state, tampered cookie, issuer mismatch, wrong nonce, wrong audience, expired token, and rogue signing key", async () => {
    const { app } = buildApp()

    const startLogin = async () => {
      const res = await app.fetch(new Request("http://localhost:3000/auth/acme"))
      const loc = new URL(res.headers.get("location")!)
      return {
        state: loc.searchParams.get("state")!,
        nonce: loc.searchParams.get("nonce")!,
        challenge: loc.searchParams.get("code_challenge")!,
        redirectUri: loc.searchParams.get("redirect_uri")!,
        txCookie: cookiePair(res, "hyper.oauth")!.split(";")[0]!,
      }
    }

    // Wrong state
    const t1 = await startLogin()
    const badState = await app.fetch(
      new Request("http://localhost:3000/auth/acme/callback?code=valid_code&state=wrong", {
        headers: { cookie: t1.txCookie },
      }),
    )
    expect(badState.status).toBe(400)
    expect(cookiePair(badState, "hyper.oauth")).toContain("Max-Age=0")

    // Tampered transaction cookie
    const badCookie = await app.fetch(
      new Request(`http://localhost:3000/auth/acme/callback?code=valid_code&state=${t1.state}`, {
        headers: { cookie: `${t1.txCookie}tampered` },
      }),
    )
    expect(badCookie.status).toBe(400)

    // RFC 9207 issuer mismatch
    const badIss = await app.fetch(
      new Request(
        `http://localhost:3000/auth/acme/callback?code=valid_code&state=${t1.state}&iss=https://evil.example.com`,
        { headers: { cookie: t1.txCookie } },
      ),
    )
    expect(badIss.status).toBe(400)

    // Wrong nonce in ID token
    const t2 = await startLogin()
    const now = Math.floor(Date.now() / 1000)
    issuedCode = {
      challenge: t2.challenge,
      nonce: t2.nonce,
      redirectUri: t2.redirectUri,
      sub: "u1",
      email: "a@b.com",
      overrideIdToken: signRs256(goodKeys.privateKey, "key-1", {
        iss: idpUrl,
        aud: CLIENT_ID,
        sub: "u1",
        nonce: "wrong-nonce",
        iat: now,
        exp: now + 300,
      }),
    }
    const badNonce = await app.fetch(
      new Request(`http://localhost:3000/auth/acme/callback?code=valid_code&state=${t2.state}`, {
        headers: { cookie: t2.txCookie },
      }),
    )
    expect(badNonce.status).toBe(401)

    // Wrong audience in ID token
    const t3 = await startLogin()
    issuedCode = {
      challenge: t3.challenge,
      nonce: t3.nonce,
      redirectUri: t3.redirectUri,
      sub: "u1",
      email: "a@b.com",
      overrideIdToken: signRs256(goodKeys.privateKey, "key-1", {
        iss: idpUrl,
        aud: "other-client",
        sub: "u1",
        nonce: t3.nonce,
        iat: now,
        exp: now + 300,
      }),
    }
    const badAud = await app.fetch(
      new Request(`http://localhost:3000/auth/acme/callback?code=valid_code&state=${t3.state}`, {
        headers: { cookie: t3.txCookie },
      }),
    )
    expect(badAud.status).toBe(401)

    // Expired ID token
    const t4 = await startLogin()
    issuedCode = {
      challenge: t4.challenge,
      nonce: t4.nonce,
      redirectUri: t4.redirectUri,
      sub: "u1",
      email: "a@b.com",
      overrideIdToken: signRs256(goodKeys.privateKey, "key-1", {
        iss: idpUrl,
        aud: CLIENT_ID,
        sub: "u1",
        nonce: t4.nonce,
        iat: now - 1000,
        exp: now - 100,
      }),
    }
    const expired = await app.fetch(
      new Request(`http://localhost:3000/auth/acme/callback?code=valid_code&state=${t4.state}`, {
        headers: { cookie: t4.txCookie },
      }),
    )
    expect(expired.status).toBe(401)

    // Signed with rogue key
    const t5 = await startLogin()
    issuedCode = {
      challenge: t5.challenge,
      nonce: t5.nonce,
      redirectUri: t5.redirectUri,
      sub: "u1",
      email: "a@b.com",
      overrideIdToken: signRs256(rogueKeys.privateKey, "key-1", {
        iss: idpUrl,
        aud: CLIENT_ID,
        sub: "u1",
        nonce: t5.nonce,
        iat: now,
        exp: now + 300,
      }),
    }
    const rogue = await app.fetch(
      new Request(`http://localhost:3000/auth/acme/callback?code=valid_code&state=${t5.state}`, {
        headers: { cookie: t5.txCookie },
      }),
    )
    expect(rogue.status).toBe(401)
  })

  test("GitHub preset fetches primary verified email when profile email is private", async () => {
    const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url === "https://github.com/login/oauth/access_token") {
        return Response.json({ access_token: "gho_123", token_type: "bearer" })
      }
      if (url === "https://api.github.com/user") {
        return Response.json({ id: 99, login: "octocat", name: "The Octocat", email: null })
      }
      if (url === "https://api.github.com/user/emails") {
        return Response.json([
          { email: "unverified@example.com", primary: true, verified: false },
          { email: "verified@example.com", primary: false, verified: true },
        ])
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const auth = oauth({
      providers: [github({ clientId: "gh_id", clientSecret: "gh_secret" })],
      redirectBase: "http://localhost:3000",
      cookieSecret: SECRET,
      fetch: mockFetch,
      onSignIn: ({ profile }) => ({ id: profile.sub, email: profile.email }),
    })

    const app = new Hyper()
      .use(session({ secret: SECRET, store: memorySessions(), secure: false }))
      .use(auth)
      .get("/me", async ({ ctx }) => ({ user: await ctx.auth.session() }))

    const loginRes = await app.fetch(new Request("http://localhost:3000/auth/github"))
    const state = new URL(loginRes.headers.get("location")!).searchParams.get("state")!
    const tx = cookiePair(loginRes, "hyper.oauth")!.split(";")[0]!

    const cbRes = await app.fetch(
      new Request(`http://localhost:3000/auth/github/callback?code=gh_code&state=${state}`, {
        headers: { cookie: tx },
      }),
    )
    expect(cbRes.status).toBe(302)

    const meRes = await app.fetch(
      new Request("http://localhost:3000/me", { headers: { cookie: extractCookies(cbRes) } }),
    )
    expect(await meRes.json()).toEqual({
      user: { id: "99", email: "verified@example.com" },
    })
  })

  test("custom route handlers, sub-app withAuth, open-redirect sanitization, and upstream errors", async () => {
    const auth = oauth({
      providers: [
        oidc({
          id: "acme",
          issuer: idpUrl,
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
        }),
      ],
      redirectBase: "http://localhost:3000",
      cookieSecret: SECRET,
      successRedirect: "/home",
      onSignIn: ({ profile }) => ({ id: profile.sub }),
    })

    const custom = auth.handlers("acme", {
      redirectUri: "http://localhost:3000/custom/cb",
    })

    const sub = new Hyper()
      .use(auth.withAuth)
      .get("/whoami", { use: [requireSession()] }, async ({ ctx }) => ({
        user: await ctx.auth.require(),
      }))

    const app = new Hyper()
      .use(session({ secret: SECRET, store: memorySessions(), secure: false }))
      .use(auth)
      .get("/custom/login", custom.login)
      .get("/custom/cb", custom.callback)
      .use("/api", sub)

    // Start login with malicious returnTo -> sanitized to /home
    const loginRes = await app.fetch(
      new Request("http://localhost:3000/custom/login?returnTo=https://evil.example/steal"),
    )
    expect(loginRes.status).toBe(302)
    const loc = new URL(loginRes.headers.get("location")!)
    expect(loc.searchParams.get("redirect_uri")).toBe("http://localhost:3000/custom/cb")
    const tx = cookiePair(loginRes, "hyper.oauth")!.split(";")[0]!

    // Upstream error does not echo raw attacker-controlled error_description
    const errRes = await app.fetch(
      new Request(
        "http://localhost:3000/custom/cb?error=access_denied&error_description=secret_leak_xyz",
        { headers: { cookie: tx } },
      ),
    )
    expect(errRes.status).toBe(401)
    expect(await errRes.text()).not.toContain("secret_leak_xyz")
    expect(cookiePair(errRes, "hyper.oauth")).toContain("Max-Age=0")

    // Valid callback on custom path works and sub-app withAuth sees ctx.auth
    issuedCode = {
      challenge: loc.searchParams.get("code_challenge")!,
      nonce: loc.searchParams.get("nonce")!,
      redirectUri: "http://localhost:3000/custom/cb",
      sub: "sub_77",
      email: "sub@example.com",
    }
    const cbRes = await app.fetch(
      new Request(
        `http://localhost:3000/custom/cb?code=valid_code&state=${encodeURIComponent(loc.searchParams.get("state")!)}`,
        { headers: { cookie: tx } },
      ),
    )
    expect(cbRes.status).toBe(302)
    expect(cbRes.headers.get("location")).toBe("/home")

    const whoRes = await app.fetch(
      new Request("http://localhost:3000/api/whoami", {
        headers: { cookie: extractCookies(cbRes) },
      }),
    )
    expect(whoRes.status).toBe(200)
    expect(await whoRes.json()).toEqual({ user: { id: "sub_77" } })
  })

  test("preserves redirectBase path prefix, cross-origin HTTPS successRedirect, errorRedirect, and fails closed on null onSignIn", async () => {
    let returnNull = false
    const auth = oauth({
      providers: [
        oidc({
          id: "acme",
          issuer: idpUrl,
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
        }),
      ],
      redirectBase: "http://localhost:3000/api/v1",
      cookieSecret: SECRET,
      successRedirect: "https://app.example.com/dashboard",
      errorRedirect: "/login",
      onSignIn: ({ profile }) =>
        returnNull ? (null as unknown as { id: string }) : { id: profile.sub },
    })

    const app = new Hyper()
      .use(session({ secret: SECRET, store: memorySessions(), secure: false }))
      .use(auth)

    // 1. redirectBase path prefix preserved in redirect_uri
    const loginRes = await app.fetch(new Request("http://localhost:3000/auth/acme"))
    const loc = new URL(loginRes.headers.get("location")!)
    expect(loc.searchParams.get("redirect_uri")).toBe(
      "http://localhost:3000/api/v1/auth/acme/callback",
    )
    const tx = cookiePair(loginRes, "hyper.oauth")!.split(";")[0]!

    // 2. errorRedirect redirects cleanly on denied consent
    const denied = await app.fetch(
      new Request("http://localhost:3000/auth/acme/callback?error=access_denied", {
        headers: { cookie: tx },
      }),
    )
    expect(denied.status).toBe(302)
    expect(denied.headers.get("location")).toBe("/login?error=oauth_denied")
    expect(cookiePair(denied, "hyper.oauth")).toContain("Max-Age=0")

    // 3. onSignIn returning null fails closed (redirects to errorRedirect, no session set)
    returnNull = true
    issuedCode = {
      challenge: loc.searchParams.get("code_challenge")!,
      nonce: loc.searchParams.get("nonce")!,
      redirectUri: loc.searchParams.get("redirect_uri")!,
      sub: "u_null",
      email: "n@example.com",
    }
    const nullRes = await app.fetch(
      new Request(
        `http://localhost:3000/auth/acme/callback?code=valid_code&state=${encodeURIComponent(loc.searchParams.get("state")!)}`,
        { headers: { cookie: tx } },
      ),
    )
    expect(nullRes.status).toBe(302)
    expect(nullRes.headers.get("location")).toBe("/login?error=oauth_invalid_user")
    expect(cookiePair(nullRes, "hyper.sid")).toBeUndefined()

    // 4. Cross-origin HTTPS successRedirect works when no returnTo is passed
    returnNull = false
    const okRes = await app.fetch(
      new Request(
        `http://localhost:3000/auth/acme/callback?code=valid_code&state=${encodeURIComponent(loc.searchParams.get("state")!)}`,
        { headers: { cookie: tx } },
      ),
    )
    expect(okRes.status).toBe(302)
    expect(okRes.headers.get("location")).toBe("https://app.example.com/dashboard")
  })

  test("multi-tenant OIDC template validates tid-matched issuer and rejects mismatched or missing tid", async () => {
    const tenantId = "11111111-2222-3333-4444-555555555555"
    let mode: "valid" | "wrong-iss" | "missing-tid" = "valid"

    const mtServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url)
        if (url.pathname === "/common/v2.0/.well-known/openid-configuration") {
          return Response.json({
            issuer: `${mtUrl}/{tenantid}/v2.0`,
            authorization_endpoint: `${mtUrl}/authorize`,
            token_endpoint: `${mtUrl}/token`,
            jwks_uri: `${mtUrl}/jwks`,
          })
        }
        if (url.pathname === "/jwks") return Response.json({ keys: [goodJwk] })
        if (url.pathname === "/token") {
          const now = Math.floor(Date.now() / 1000)
          const payload =
            mode === "valid"
              ? {
                  iss: `${mtUrl}/${tenantId}/v2.0`,
                  tid: tenantId,
                  aud: CLIENT_ID,
                  sub: "ms_user",
                  nonce: issuedCode!.nonce,
                  iat: now,
                  exp: now + 300,
                }
              : mode === "wrong-iss"
                ? {
                    iss: `${mtUrl}/99999999-2222-3333-4444-555555555555/v2.0`,
                    tid: tenantId,
                    aud: CLIENT_ID,
                    sub: "ms_user",
                    nonce: issuedCode!.nonce,
                    iat: now,
                    exp: now + 300,
                  }
                : {
                    iss: `${mtUrl}/${tenantId}/v2.0`,
                    aud: CLIENT_ID,
                    sub: "ms_user",
                    nonce: issuedCode!.nonce,
                    iat: now,
                    exp: now + 300,
                  }
          return Response.json({
            access_token: "at_ms",
            token_type: "Bearer",
            id_token: signRs256(goodKeys.privateKey, "key-1", payload),
          })
        }
        return new Response("not found", { status: 404 })
      },
    })
    const mtUrl = `http://127.0.0.1:${mtServer.port}`

    try {
      const auth = oauth({
        providers: [
          oidc({
            id: "ms",
            issuer: `${mtUrl}/common/v2.0`,
            multiTenantTemplate: `${mtUrl}/{tenantid}/v2.0`,
            clientId: CLIENT_ID,
            clientSecret: CLIENT_SECRET,
          }),
        ],
        redirectBase: "http://localhost:3000",
        cookieSecret: SECRET,
        onSignIn: ({ profile }) => ({ id: profile.sub }),
      })
      const app = new Hyper()
        .use(session({ secret: SECRET, store: memorySessions(), secure: false }))
        .use(auth)

      const run = async (m: typeof mode) => {
        mode = m
        const l = await app.fetch(new Request("http://localhost:3000/auth/ms"))
        const loc = new URL(l.headers.get("location")!)
        issuedCode = {
          challenge: loc.searchParams.get("code_challenge")!,
          nonce: loc.searchParams.get("nonce")!,
          redirectUri: loc.searchParams.get("redirect_uri")!,
          sub: "ms_user",
          email: "ms@example.com",
        }
        return app.fetch(
          new Request(
            `http://localhost:3000/auth/ms/callback?code=valid_code&state=${encodeURIComponent(loc.searchParams.get("state")!)}`,
            { headers: { cookie: cookiePair(l, "hyper.oauth")!.split(";")[0]! } },
          ),
        )
      }

      expect((await run("valid")).status).toBe(302)
      expect((await run("wrong-iss")).status).toBe(401)
      expect((await run("missing-tid")).status).toBe(401)
    } finally {
      mtServer.stop(true)
    }
  })

  test("pressure test: 50 concurrent independent OAuth login -> callback flows stay isolated", async () => {
    const mockFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
      if (url === "https://github.com/login/oauth/access_token") {
        const form = new URLSearchParams(String(init?.body ?? ""))
        const code = form.get("code")!
        return Response.json({ access_token: `tok_${code}`, token_type: "bearer" })
      }
      if (url === "https://api.github.com/user") {
        const authz = new Headers(init?.headers).get("authorization") ?? ""
        const id = authz.replace("Bearer tok_code_", "")
        return Response.json({ id, login: `user_${id}`, email: `u${id}@example.com` })
      }
      return new Response("not found", { status: 404 })
    }) as typeof fetch

    const auth = oauth({
      providers: [github({ clientId: "gh_id", clientSecret: "gh_secret" })],
      redirectBase: "http://localhost:3000",
      cookieSecret: SECRET,
      fetch: mockFetch,
      onSignIn: ({ profile }) => ({ id: profile.sub, email: profile.email }),
    })

    const app = new Hyper()
      .use(session({ secret: SECRET, store: memorySessions(), secure: false }))
      .use(auth)
      .get("/me", { use: [requireSession()] }, async ({ ctx }) => ({
        user: await ctx.auth.require(),
      }))

    const results = await Promise.all(
      Array.from({ length: 50 }, async (_, i) => {
        const loginRes = await app.fetch(new Request("http://localhost:3000/auth/github"))
        const state = new URL(loginRes.headers.get("location")!).searchParams.get("state")!
        const tx = cookiePair(loginRes, "hyper.oauth")!.split(";")[0]!
        const cbRes = await app.fetch(
          new Request(
            `http://localhost:3000/auth/github/callback?code=code_${i}&state=${encodeURIComponent(state)}`,
            { headers: { cookie: tx } },
          ),
        )
        const meRes = await app.fetch(
          new Request("http://localhost:3000/me", { headers: { cookie: extractCookies(cbRes) } }),
        )
        return (await meRes.json()) as { user: { id: string; email: string } }
      }),
    )

    for (let i = 0; i < 50; i++) {
      expect(results[i]).toEqual({ user: { id: String(i), email: `u${i}@example.com` } })
    }
  })
})
