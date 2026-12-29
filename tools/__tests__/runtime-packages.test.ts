/**
 * Production middleware stack verification across real Node.js (`node.serve()`)
 * and compiled bare Cloudflare Workers (`conditions: ["workerd", "worker"]`, zero `Bun`/`process`/`Buffer`).
 *
 * Ensures everyday production packages (`auth`, `cors`, `health`, `timing`, `etag`, `cache`,
 * `rate-limit`, `idempotency`, `log`, `workos`, `webhook`, `session`, `otel`) never
 * regress into Bun-only globals, broken `Request` derivation, or lost WeakMap state.
 */

import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"

const REPO_ROOT = resolve(import.meta.dir, "../..")
const CORE_DIR = resolve(REPO_ROOT, "packages/core")
const REQUIRE_NODE = Boolean(process.env.CI || process.env.HYPER_REQUIRE_NODE)

function pkgEntry(name: string): string {
  return JSON.stringify(resolve(REPO_ROOT, `packages/${name}/src/index.ts`))
}

function resolveNodeBin(): string | null {
  const bin = Bun.which("node")
  if (!bin && REQUIRE_NODE) {
    throw new Error(
      "Node.js binary not found on PATH while CI / HYPER_REQUIRE_NODE is set. Refusing to silently skip runtime package tests.",
    )
  }
  return bin
}

describe("Production middleware stack cross-runtime verification", () => {
  test("pure Web Standards middleware stack runs cleanly in compiled Cloudflare Workers bundle (zero Bun/process/Buffer/node:*)", async () => {
    const nodeBin = resolveNodeBin()
    if (!nodeBin) return

    const dir = await mkdtemp(join(CORE_DIR, ".tmp-cf-stack-"))
    try {
      const entry = join(dir, "worker-stack.ts")
      await writeFile(
        entry,
        `
import { Hyper } from "@hyper/core"
import { cloudflare } from "@hyper/core/cloudflare"
import { authContext, requireSession } from ${pkgEntry("auth")}
import { cache } from ${pkgEntry("cache")}
import { cors } from ${pkgEntry("cors")}
import { etagMiddleware } from ${pkgEntry("etag")}
import { health } from ${pkgEntry("health")}
import { idempotency } from ${pkgEntry("idempotency")}
import { log, memoryDrain, stdoutDrain } from ${pkgEntry("log")}
import { rateLimit } from ${pkgEntry("rate-limit")}
import { timingPlugin } from ${pkgEntry("timing")}

export async function runStack(): Promise<Record<string, unknown>> {
  const mem = memoryDrain()
  let cacheHits = 0
  let orderCount = 0

  const api = new Hyper({ security: { headers: true } })
    .use(cors({ origin: ["https://app.example.com"] }))
    .use(health({ checks: { db: async () => true } }))
    .use(timingPlugin())
    .use(log({ drains: [mem] }))
    .use(
      authContext<{ id: string }>({
        lookup: (req) =>
          req.headers.get("authorization") === "Bearer edge-tok" ? { id: "usr_1" } : null,
      }),
    )
    .get("/etag", { use: [etagMiddleware()] }, () => ({ v: 1 }))
    .get("/cached", { use: [cache({ maxAge: 60 })] }, () => ({ n: ++cacheHits }))
    .get("/limited", { use: [rateLimit({ limit: 2, window: "1m" })] }, () => ({ ok: true }))
    .post("/orders", { use: [idempotency()] }, ({ body }) => ({
      order: ++orderCount,
      body,
    }))
    .get("/me", { use: [requireSession()] }, async ({ ctx }) => {
      const s = await ctx.auth.require()
      return { userId: s.id }
    })

  const worker = cloudflare.serve(api)
  const ipHeaders = { "cf-connecting-ip": "203.0.113.50" }

  // 1. CORS preflight
  const rPreflight = await worker.fetch(
    new Request("https://edge.test/etag", {
      method: "OPTIONS",
      headers: { origin: "https://app.example.com", "access-control-request-method": "GET" },
    }),
    {},
  )

  // 2. Health readiness check (exercises Web performance.now() fallback, no Bun.nanoseconds)
  const rReady = await worker.fetch(new Request("https://edge.test/readyz"), {})
  const readyJson = await rReady.json()

  // 3. ETag + Server-Timing + CORS headers
  const rEtag1 = await worker.fetch(
    new Request("https://edge.test/etag", {
      headers: { origin: "https://app.example.com", ...ipHeaders },
    }),
    {},
  )
  const tag = rEtag1.headers.get("etag")!
  const timingHdr = rEtag1.headers.get("server-timing")
  const rEtag2 = await worker.fetch(
    new Request("https://edge.test/etag", {
      headers: { "if-none-match": tag, ...ipHeaders },
    }),
    {},
  )

  // 4. Cache hit
  const rCache1 = await (await worker.fetch(new Request("https://edge.test/cached"), {})).json()
  const rCache2 = await (await worker.fetch(new Request("https://edge.test/cached"), {})).json()

  // 5. Rate limit enforcement
  const rLim1 = await worker.fetch(new Request("https://edge.test/limited", { headers: ipHeaders }), {})
  const rLim2 = await worker.fetch(new Request("https://edge.test/limited", { headers: ipHeaders }), {})
  const rLim3 = await worker.fetch(new Request("https://edge.test/limited", { headers: ipHeaders }), {})

  // 6. Idempotency replay + body-mismatch 422 (exercises Web Crypto SHA-256 fallback)
  const rIdem1 = await worker.fetch(
    new Request("https://edge.test/orders", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "k-1", ...ipHeaders },
      body: JSON.stringify({ sku: "pro" }),
    }),
    {},
  )
  const idem1Json = await rIdem1.json()
  const rIdem2 = await worker.fetch(
    new Request("https://edge.test/orders", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "k-1", ...ipHeaders },
      body: JSON.stringify({ sku: "pro" }),
    }),
    {},
  )
  const idem2Json = await rIdem2.json()
  const rIdemMismatch = await worker.fetch(
    new Request("https://edge.test/orders", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "k-1", ...ipHeaders },
      body: JSON.stringify({ sku: "enterprise" }),
    }),
    {},
  )

  // 7. Bearer auth
  const rMeUnauth = await worker.fetch(new Request("https://edge.test/me"), {})
  const rMeOk = await worker.fetch(
    new Request("https://edge.test/me", { headers: { authorization: "Bearer edge-tok" } }),
    {},
  )
  const meJson = await rMeOk.json()

  // 8. stdoutDrain works with process deleted (falls back to console.log cleanly)
  const origLog = console.log
  const logged: string[] = []
  console.log = (s: string) => { logged.push(s) }
  try {
    stdoutDrain().write({ ts: "t", level: "info", msg: "cf-ok" })
  } finally {
    console.log = origLog
  }

  return {
    preflight: [rPreflight.status, rPreflight.headers.get("access-control-allow-origin")],
    ready: [rReady.status, readyJson.status],
    etag: [rEtag1.status, Boolean(tag), rEtag2.status, Boolean(timingHdr && timingHdr.includes("total;dur="))],
    cache: [rCache1, rCache2],
    rateLimit: [rLim1.status, rLim2.status, rLim3.status],
    idempotency: [
      rIdem1.status,
      idem1Json,
      rIdem2.status,
      rIdem2.headers.get("idempotent-replayed"),
      idem2Json,
      rIdemMismatch.status,
    ],
    auth: [rMeUnauth.status, rMeOk.status, meJson],
    logEvents: mem.events.length,
    stdoutFallbackLogged: logged.length === 1 && logged[0]!.includes("cf-ok"),
  }
}
`,
      )

      const built = await Bun.build({
        entrypoints: [entry],
        target: "browser",
        conditions: ["workerd", "worker"],
        format: "esm",
        minify: true,
        metafile: true,
      })
      expect(built.success).toBe(true)
      const code = await built.outputs[0]!.text()
      expect(/\bBuffer\b/.test(code)).toBe(false)
      expect(/from\s*["']node:/.test(code)).toBe(false)

      const outPath = join(dir, "worker-stack.mjs")
      await writeFile(outPath, code)

      const proc = Bun.spawnSync(
        [
          nodeBin,
          "-e",
          `
          const { runStack } = await import(${JSON.stringify(outPath)});
          if (typeof Bun !== "undefined") throw new Error("expected non-Bun V8 runtime");
          const savedProcess = globalThis.process;
          delete globalThis.process;
          let out;
          try {
            out = await runStack();
          } finally {
            globalThis.process = savedProcess;
          }
          console.log(JSON.stringify(out));
          `,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      expect(proc.exitCode, proc.stderr.toString()).toBe(0)
      const res = JSON.parse(proc.stdout.toString().trim()) as Record<string, unknown>

      expect(res.preflight).toEqual([204, "https://app.example.com"])
      expect(res.ready).toEqual([200, "ok"])
      expect(res.etag).toEqual([200, true, 304, true])
      expect(res.cache).toEqual([{ n: 1 }, { n: 1 }])
      expect(res.rateLimit).toEqual([200, 200, 429])
      expect(res.idempotency).toEqual([
        200,
        { order: 1, body: { sku: "pro" } },
        200,
        "true",
        { order: 1, body: { sku: "pro" } },
        422,
      ])
      expect(res.auth).toEqual([401, 200, { userId: "usr_1" }])
      expect(res.logEvents as number).toBeGreaterThanOrEqual(8)
      expect(res.stdoutFallbackLogged).toBe(true)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  test("full production middleware stack (including webhook + rawBody, session, otel traceHeaders on rawBody, workos cookie auth) runs live on real Node.js node.serve()", async () => {
    const nodeBin = resolveNodeBin()
    if (!nodeBin) return

    const dir = await mkdtemp(join(CORE_DIR, ".tmp-node-stack-"))
    try {
      const entry = join(dir, "node-stack.ts")
      await writeFile(
        entry,
        `
import { createHmac } from "node:crypto"
import { Hyper } from "@hyper/core"
import { node } from "@hyper/core/node"
import { cors } from ${pkgEntry("cors")}
import { health } from ${pkgEntry("health")}
import { idempotency } from ${pkgEntry("idempotency")}
import { log, memoryDrain } from ${pkgEntry("log")}
import { otel, traceHeaders } from ${pkgEntry("otel")}
import { rateLimit } from ${pkgEntry("rate-limit")}
import { session } from ${pkgEntry("session")}
import { timingPlugin } from ${pkgEntry("timing")}
import { webhook } from ${pkgEntry("webhook")}
import { workosAuth, type WorkOSAuthenticator } from ${pkgEntry("workos")}

const WEBHOOK_SECRET = "whsec_node_live_test_secret_123456"
const SESSION_SECRET = "s".repeat(48)
const mem = memoryDrain()
let orders = 0

type SealedSession = ReturnType<WorkOSAuthenticator["userManagement"]["loadSealedSession"]>

const stubWorkos: WorkOSAuthenticator = {
  userManagement: {
    loadSealedSession({ sessionData }) {
      const session: Pick<SealedSession, "authenticate" | "refresh"> = {
        async authenticate() {
          if (sessionData === "valid-cookie") {
            return {
              authenticated: true,
              user: { id: "usr_wos" },
              sessionId: "sess_wos",
            } as Awaited<ReturnType<SealedSession["authenticate"]>>
          }
          return { authenticated: false, reason: "invalid_jwt" } as Awaited<
            ReturnType<SealedSession["authenticate"]>
          >
        },
        async refresh() {
          return { authenticated: false } as Awaited<ReturnType<SealedSession["refresh"]>>
        },
      }
      return session as SealedSession
    },
  },
}

const sessionMw = session({ secret: SESSION_SECRET, cookie: { secure: false } })

const api = new Hyper({ security: { headers: true } })
  .use(cors({ origin: ["https://app.example.com"] }))
  .use(health({ checks: { ok: async () => true } }))
  .use(timingPlugin())
  .use(log({ drains: [mem] }))
  .use(workosAuth(stubWorkos, { cookiePassword: "a".repeat(32) }))
  .use(webhook({ path: "/hooks/github", provider: "github", secret: WEBHOOK_SECRET }))
  .post(
    "/hooks/github",
    {
      rawBody: true,
      use: [
        otel({ acceptTraceparent: true }),
        webhook({ provider: "github", secret: WEBHOOK_SECRET }),
      ],
    },
    async (c) => {
      const rawText = await c.req.text()
      return {
        verifiedBytes: c.ctx.webhook.rawBody.byteLength,
        rawText,
        trace: traceHeaders(c),
      }
    },
  )
  .post("/orders", { use: [idempotency(), rateLimit({ limit: 5, window: "1m" })] }, ({ body }) => ({
    id: ++orders,
    body,
  }))
  .post("/login", { use: [sessionMw] }, ({ ctx }) => {
    ctx.session.set("user", "ada")
    return { loggedIn: true }
  })
  .get("/profile", { use: [sessionMw] }, ({ ctx }) => ({
    user: ctx.session.get("user") ?? null,
  }))
  .get("/workos-me", async ({ ctx }) => {
    const s = await ctx.auth.require()
    return { userId: s.user.id }
  })

const srv = await node.serve(api, { port: 0, shutdownSignals: false })
try {
  // 1. Health + timing
  const rReady = await fetch(srv.url + "/readyz")
  const readyJson = await rReady.json()

  // 2. Signed GitHub webhook + rawBody + preRoute & middleware dedupe + OTel traceHeaders across rawBody!
  const payload = '{"action":"opened"}'
  const sig = "sha256=" + createHmac("sha256", WEBHOOK_SECRET).update(payload).digest("hex")
  const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
  const rHookOk = await fetch(srv.url + "/hooks/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": sig,
      traceparent,
    },
    body: payload,
  })
  const hookJson = await rHookOk.json()

  const rHookBad = await fetch(srv.url + "/hooks/github", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": "sha256=" + "0".repeat(64),
    },
    body: payload,
  })

  // 3. Idempotency replay + mismatch 422 + rate-limit over real Node HTTP
  const rOrd1 = await fetch(srv.url + "/orders", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "ord-1" },
    body: JSON.stringify({ amount: 42 }),
  })
  const ord1 = await rOrd1.json()
  const rOrd2 = await fetch(srv.url + "/orders", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "ord-1" },
    body: JSON.stringify({ amount: 42 }),
  })
  const ord2 = await rOrd2.json()
  const rOrdMismatch = await fetch(srv.url + "/orders", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "ord-1" },
    body: JSON.stringify({ amount: 999 }),
  })

  // 4. Signed session cookie round-trip over real Node HTTP
  const rLogin = await fetch(srv.url + "/login", { method: "POST" })
  const cookieHeader = rLogin.headers.getSetCookie()[0]?.split(";")[0] ?? ""
  const rProfile = await fetch(srv.url + "/profile", { headers: { cookie: cookieHeader } })
  const profileJson = await rProfile.json()

  // 5. WorkOS cookie auth on Node (exercises platform.createCookieMap without Bun.CookieMap)
  const rWosUnauth = await fetch(srv.url + "/workos-me")
  const rWosOk = await fetch(srv.url + "/workos-me", {
    headers: { cookie: "wos-session=valid-cookie" },
  })
  const wosJson = await rWosOk.json()

  console.log(JSON.stringify({
    ready: [rReady.status, readyJson.status],
    hookOk: [rHookOk.status, hookJson, Boolean(rHookOk.headers.get("server-timing"))],
    hookBad: rHookBad.status,
    orders: [ord1, ord2, rOrd2.headers.get("idempotent-replayed"), rOrdMismatch.status],
    session: [rLogin.status, rProfile.status, profileJson],
    workos: [rWosUnauth.status, rWosOk.status, wosJson],
    logEvents: mem.events.length,
  }))
} finally {
  await srv.close(false)
}
`,
      )

      const built = await Bun.build({
        entrypoints: [entry],
        target: "node",
        conditions: ["node"],
        format: "esm",
        minify: true,
      })
      expect(built.success).toBe(true)

      const outPath = join(dir, "node-stack.mjs")
      await writeFile(outPath, await built.outputs[0]!.text())
      const proc = Bun.spawnSync([nodeBin, outPath], { stdout: "pipe", stderr: "pipe" })
      expect(proc.exitCode, proc.stderr.toString()).toBe(0)
      const res = JSON.parse(proc.stdout.toString().trim()) as Record<string, unknown>

      expect(res.ready).toEqual([200, "ok"])
      expect(res.hookOk).toEqual([
        200,
        {
          verifiedBytes: '{"action":"opened"}'.length,
          rawText: '{"action":"opened"}',
          trace: { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" },
        },
        true,
      ])
      expect(res.hookBad).toBe(401)
      expect(res.orders).toEqual([
        { id: 1, body: { amount: 42 } },
        { id: 1, body: { amount: 42 } },
        "true",
        422,
      ])
      expect(res.session).toEqual([200, 200, { user: "ada" }])
      expect(res.workos).toEqual([401, 200, { userId: "usr_wos" }])
      expect(res.logEvents as number).toBeGreaterThanOrEqual(6)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
