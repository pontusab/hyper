/**
 * Tests for the pure Web Standards platform driver (`platform/web.ts`),
 * RFC 6265 `WebCookieMap`, `fetch-compiler.ts` (HTTP + HTTPS HSTS fast paths),
 * and the first-class Cloudflare Workers adapter (`@hyper/core/cloudflare`).
 */

import { describe, expect, spyOn, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import {
  Hyper,
  WebCookieMap,
  app,
  clientIp,
  route,
  setDeferredTracker,
  type StandardSchemaV1,
} from "../index.ts"
import { cloudflare, getCloudflareContext } from "../adapters/cloudflare.ts"
import { bunPlatform } from "../platform/bun.ts"
import { webPlatform } from "../platform/web.ts"

describe("WebCookieMap (pure Web Standards RFC 6265 parity with Bun.CookieMap)", () => {
  test("parses incoming cookies, preserves quoted values and '=' inside values", () => {
    const map = new WebCookieMap('a=1; b="hello=world"; c=foo=bar; empty=')
    expect(map.size).toBe(4)
    expect(map.get("a")).toBe("1")
    expect(map.get("b")).toBe("hello=world")
    expect(map.get("c")).toBe("foo=bar")
    expect(map.get("empty")).toBe("")
    expect(map.get("missing")).toBeNull()
    expect(map.has("a")).toBe(true)
    expect(map.has("missing")).toBe(false)
    expect(map.toJSON()).toEqual({ a: "1", b: "hello=world", c: "foo=bar", empty: "" })
    expect(map.toSetCookieHeaders()).toEqual([])
  })

  test("serializes Set-Cookie headers matching Bun.CookieMap defaults and attributes", () => {
    const web = new WebCookieMap("old=1")
    const bun = new Bun.CookieMap("old=1")

    web.set("x", "1")
    bun.set("x", "1")
    web.set("expSec", "1", { expires: 1700000000 })
    bun.set("expSec", "1", { expires: 1700000000 })
    web.set("expDate", "1", { expires: new Date("2027-01-01T00:00:00Z") })
    bun.set("expDate", "1", { expires: new Date("2027-01-01T00:00:00Z") })
    web.set("y", "2", {
      domain: "example.com",
      path: "/api",
      maxAge: 60,
      secure: true,
      httpOnly: true,
      partitioned: true,
      sameSite: "strict",
    })
    bun.set("y", "2", {
      domain: "example.com",
      path: "/api",
      maxAge: 60,
      secure: true,
      httpOnly: true,
      partitioned: true,
      sameSite: "strict",
    })
    web.delete("old")
    bun.delete("old")

    expect(web.toSetCookieHeaders()).toEqual(bun.toSetCookieHeaders())
    expect(web.get("old")).toBeNull()
    expect(web.get("y")).toBe("2")
  })

  test("rejects CR/LF/NUL/semicolon/non-ASCII header injection in cookie names, values, and attributes", () => {
    const map = new WebCookieMap("__proto__=polluted; safe=1")
    expect(() => map.set("bad\r\nname", "1")).toThrow(TypeError)
    expect(() => map.set("bad name", "1")).toThrow(TypeError)
    expect(() => map.set("café", "1")).toThrow(TypeError)
    expect(() => map.set("ok", "val\r\nX-Evil: 1")).toThrow(TypeError)
    expect(() => map.set("ok", "val; HttpOnly")).toThrow(TypeError)
    expect(() => map.set("ok", "1", { path: "/\r\nX-Evil: 1" })).toThrow(TypeError)
    expect(() => map.set("ok", "1", { domain: "a.com; Secure" })).toThrow(TypeError)
    expect(() => map.set("ok", "1", { maxAge: Number.NaN })).toThrow(TypeError)
    const json = map.toJSON()
    expect(Object.getPrototypeOf(json)).toBeNull()
    expect(json.safe).toBe("1")
  })
})

describe("webPlatform driver parity with bunPlatform", () => {
  test("utf8ByteLength matches Buffer.byteLength across ASCII, multi-byte UTF-8, and emoji surrogate pairs", () => {
    const samples = ["", "hello world", "café naïve", "日本語テスト", "🚀🔥👨‍👩‍👧‍👦", "mix-é-🚀-end"]
    for (const s of samples) {
      expect(webPlatform.utf8ByteLength(s)).toBe(bunPlatform.utf8ByteLength(s))
    }
  })

  test("timingSafeEqualStr enforces exact UTF-8 byte equality", () => {
    expect(webPlatform.timingSafeEqualStr("secret-123", "secret-123")).toBe(true)
    expect(webPlatform.timingSafeEqualStr("secret-123", "secret-124")).toBe(false)
    expect(webPlatform.timingSafeEqualStr("short", "longer-secret")).toBe(false)
    expect(webPlatform.timingSafeEqualStr("café", "café")).toBe(true)
    expect(webPlatform.timingSafeEqualStr("café", "cafe")).toBe(false)
    expect(webPlatform.timingSafeEqualStr("", "")).toBe(true)
  })

  test("xxh3 hashes strings, TypedArrays, and ArrayBuffers deterministically", () => {
    const h1 = webPlatform.xxh3("hello world")
    const h2 = webPlatform.xxh3("hello world")
    const h3 = webPlatform.xxh3("hello world!")
    const bytes = new TextEncoder().encode("hello world")
    expect(h1).toBe(h2)
    expect(h1).not.toBe(h3)
    expect(webPlatform.xxh3(bytes)).toBe(h1)
    expect(webPlatform.xxh3(bytes.buffer)).toBe(h1)
  })

  test("generateRequestId returns valid UUIDs and launchServer fails with actionable guide", async () => {
    const id1 = webPlatform.generateRequestId()
    const id2 = webPlatform.generateRequestId()
    expect(id1).toMatch(/^[0-9a-f-]{36}$/)
    expect(id1).not.toBe(id2)

    const { launchServer } = await import("../platform/web.ts")
    expect(() => launchServer({} as never)).toThrow(/cloudflare\.serve\(app\)/)
  })
})

describe("fetch-compiler fast paths (HTTP + production HTTPS HSTS)", () => {
  test("pre-compiled pure-input & static routes preserve security headers, HSTS, and error redaction", async () => {
    const prevEnv = process.env.NODE_ENV
    process.env.NODE_ENV = "production"
    try {
      const built = app({
        security: { headers: true },
        routes: [
          route.get("/static").staticJson({ ok: true }),
          route.get("/text").handle(() => "pong"),
          route.get("/users/:id").handle(({ params }) => ({ id: params.id })),
          route.get("/search").handle(({ query }) => ({ q: (query as Record<string, string>).q })),
          route.get("/async").handle(async ({ req }) => ({ method: req.method })),
          route.get("/boom").handle(async () => {
            throw new Error("internal_secret_db_error")
          }),
        ],
      })

      // HTTPS production request emits HSTS on every fast-path tier
      const rStatic = await built.fetch(new Request("https://worker.example.com/static"))
      expect(rStatic.status).toBe(200)
      expect(await rStatic.json()).toEqual({ ok: true })
      expect(rStatic.headers.get("strict-transport-security")).toContain("max-age=")
      expect(rStatic.headers.get("x-content-type-options")).toBe("nosniff")

      // Plain HTTP does NOT emit HSTS
      const rHttp = await built.fetch(new Request("http://worker.example.com/text"))
      expect(await rHttp.text()).toBe("pong")
      expect(rHttp.headers.get("content-type")).toContain("text/plain")
      expect(rHttp.headers.get("strict-transport-security")).toBeNull()

      const rParam = await built.fetch(new Request("https://worker.example.com/users/42"))
      expect(await rParam.json()).toEqual({ id: "42" })
      expect(rParam.headers.get("strict-transport-security")).toContain("max-age=")

      const rQuery = await built.fetch(new Request("https://worker.example.com/search?q=hyper"))
      expect(await rQuery.json()).toEqual({ q: "hyper" })

      const rAsync = await built.fetch(new Request("https://worker.example.com/async"))
      expect(await rAsync.json()).toEqual({ method: "GET" })
      expect(rAsync.headers.get("strict-transport-security")).toContain("max-age=")

      // Async error on fast path must redact internal error messages and keep security headers
      const rBoom = await built.fetch(new Request("https://worker.example.com/boom"))
      expect(rBoom.status).toBe(500)
      const body = await rBoom.text()
      expect(body).not.toContain("internal_secret_db_error")
      expect(rBoom.headers.get("strict-transport-security")).toContain("max-age=")
    } finally {
      process.env.NODE_ENV = prevEnv
    }
  })
})

describe("@hyper/core/cloudflare adapter", () => {
  interface WorkerEnv {
    readonly KV_PREFIX: string
    readonly API_SECRET: string
  }

  for (const derive of [false, true]) {
    test(`rawBody keeps Worker bindings and waitUntil ${derive ? "with" : "without"} derive`, async () => {
      const api = new Hyper().use(cloudflare<WorkerEnv>())
      if (derive) api.derive(() => ({}))
      api.post("/raw", { rawBody: true }, async ({ req, ctx, defer }) => {
        const text = await req.text()
        defer(() => Promise.resolve())
        return {
          text,
          prefix: ctx.env.KV_PREFIX,
          sameContext: getCloudflareContext(req).ctx === ctx.executionCtx,
        }
      })

      const worker = cloudflare.serve(api)
      await Promise.all(
        ["a", "b"].map(async (tag) => {
          const req = new Request("https://api.example.com/raw", { method: "POST", body: tag })
          if (tag === "b") Object.freeze(req)
          const waited: Promise<unknown>[] = []
          const res = await worker.fetch(
            req,
            { KV_PREFIX: tag, API_SECRET: "test" },
            {
              waitUntil(p) {
                waited.push(p)
              },
            },
          )
          expect(res.status).toBe(200)
          expect(await res.json()).toEqual({ text: tag, prefix: tag, sameContext: true })
          expect(waited.length).toBe(1)
          await Promise.all(waited)
        }),
      )
    })
  }

  test("rawBody keeps a deferred tracker registered on the incoming Request", async () => {
    const api = new Hyper().post("/raw", { rawBody: true }, async ({ req, defer }) => {
      defer(() => Promise.resolve())
      return { text: await req.text() }
    })
    const req = new Request("https://api.example.com/raw", { method: "POST", body: "ok" })
    const waited: Promise<void>[] = []
    setDeferredTracker(req, (p) => waited.push(p))
    const res = await api.fetch(req)
    expect(await res.json()).toEqual({ text: "ok" })
    expect(waited.length).toBe(1)
    await Promise.all(waited)
  })

  test("isolates per-request env bindings, wires defer() to waitUntil(), and binds CF-Connecting-IP", async () => {
    const events: string[] = []
    const appInstance = new Hyper()
      .use(cloudflare<WorkerEnv>())
      .get("/whoami", ({ req, ctx, defer }) => {
        defer(async () => {
          await Promise.resolve()
          events.push(`deferred:${ctx.env.KV_PREFIX}`)
        })
        return {
          prefix: ctx.env.KV_PREFIX,
          hasExecCtx: typeof ctx.executionCtx.waitUntil === "function",
          ip: clientIp(req),
        }
      })

    const worker = cloudflare.serve<WorkerEnv>(appInstance)
    const waited: Promise<unknown>[] = []
    const execCtx = {
      waitUntil(p: Promise<unknown>) {
        waited.push(p)
      },
    }

    const reqA = new Request("https://api.example.com/whoami", {
      headers: { "cf-connecting-ip": "203.0.113.10" },
    })
    const reqB = new Request("https://api.example.com/whoami", {
      headers: { "cf-connecting-ip": "198.51.100.7" },
    })

    const [resA, resB] = await Promise.all([
      worker.fetch(reqA, { KV_PREFIX: "tenant-a", API_SECRET: "a" }, execCtx),
      worker.fetch(reqB, { KV_PREFIX: "tenant-b", API_SECRET: "b" }, execCtx),
    ])

    expect(await resA.json()).toEqual({ prefix: "tenant-a", hasExecCtx: true, ip: "203.0.113.10" })
    expect(await resB.json()).toEqual({ prefix: "tenant-b", hasExecCtx: true, ip: "198.51.100.7" })

    // defer() tasks were registered with executionCtx.waitUntil()
    expect(waited.length).toBe(2)
    await Promise.all(waited)
    expect(events.sort()).toEqual(["deferred:tenant-a", "deferred:tenant-b"])

    // Plain app.fetch() (outside cloudflare.serve) MUST NOT trust CF-Connecting-IP
    const plainApp = new Hyper().get("/ip", ({ req }) => ({ ip: clientIp(req) }))
    const plainRes = await plainApp.fetch(
      new Request("https://api.example.com/ip", {
        headers: { "cf-connecting-ip": "203.0.113.99" },
      }),
    )
    expect(await plainRes.json()).toEqual({ ip: null })
  })

  test("trustCfConnectingIp: false opts out of CF-Connecting-IP binding", async () => {
    const worker = cloudflare.serve(
      new Hyper().get("/ip", ({ req }) => ({ ip: clientIp(req) })),
      { trustCfConnectingIp: false },
    )
    const res = await worker.fetch(
      new Request("https://api.example.com/ip", {
        headers: { "cf-connecting-ip": "203.0.113.55" },
      }),
      {},
    )
    expect(await res.json()).toEqual({ ip: null })
  })

  test("cloudflare() fails closed outside cloudflare.serve()", async () => {
    const appInstance = new Hyper()
      .use(cloudflare<WorkerEnv>())
      .get("/x", ({ ctx }) => ({ prefix: ctx.env.KV_PREFIX }))

    const res = await appInstance.fetch(new Request("https://api.example.com/x"))
    expect(res.status).toBe(500)
    expect(() => getCloudflareContext(new Request("https://api.example.com/x"))).toThrow(
      /unavailable/,
    )
  })

  test("frozen Request still receives Worker env through the WeakMap fallback", async () => {
    const worker = cloudflare.serve(
      new Hyper()
        .use(cloudflare<WorkerEnv>())
        .get("/ctx", ({ ctx }) => ({ prefix: ctx.env.KV_PREFIX })),
    )
    const req = new Request("https://api.example.com/ctx")
    Object.freeze(req)
    const res = await worker.fetch(req, { KV_PREFIX: "frozen", API_SECRET: "secret" })
    expect(await res.json()).toEqual({ prefix: "frozen" })
  })

  test("getCloudflareContext returns the same request env as ctx.env", async () => {
    const worker = cloudflare.serve(
      new Hyper().use(cloudflare<WorkerEnv>()).get("/ctx", ({ req, ctx }) => ({
        fromCtx: ctx.env.KV_PREFIX,
        fromGet: getCloudflareContext<WorkerEnv>(req).env.KV_PREFIX,
      })),
    )
    const res = await worker.fetch(new Request("https://api.example.com/ctx"), {
      KV_PREFIX: "tenant-a",
      API_SECRET: "secret",
    })
    expect(await res.json()).toEqual({ fromCtx: "tenant-a", fromGet: "tenant-a" })
  })

  test(".env(schema) validates Worker env and types ctx.env without cloudflare()", async () => {
    const envSchema: StandardSchemaV1<unknown, { readonly STAGE: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate(input) {
          const STAGE = (input as { STAGE?: string }).STAGE
          return typeof STAGE === "string"
            ? { value: { STAGE } }
            : { issues: [{ message: "missing STAGE", path: ["STAGE"] }] }
        },
      },
    }
    const worker = cloudflare.serve(
      new Hyper().env(envSchema).get("/stage", ({ ctx }) => ({ stage: ctx.env.STAGE })),
    )
    const res = await worker.fetch(new Request("https://api.example.com/stage"), { STAGE: "prod" })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ stage: "prod" })
  })

  test(".env(schema) validates once per env reference and exposes vars + bindings on ctx.env", async () => {
    let validations = 0
    const envSchema: StandardSchemaV1<
      unknown,
      { readonly STAGE: string; readonly SECRET: string; readonly MAX_ITEMS: number }
    > = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate(input) {
          validations++
          const obj = input as Record<string, unknown>
          if (typeof obj?.STAGE !== "string" || typeof obj?.SECRET !== "string") {
            return { issues: [{ message: "missing required var", path: ["STAGE"] }] }
          }
          return {
            value: {
              STAGE: obj.STAGE,
              SECRET: obj.SECRET,
              MAX_ITEMS: Number(obj.MAX_ITEMS ?? 10),
            },
          }
        },
      },
    }

    interface Bindings {
      readonly CACHE: { get(k: string): string }
    }

    const appInstance = new Hyper()
      .env({ schema: envSchema, secrets: ["SECRET"] })
      .use(cloudflare<Bindings>())
      .get("/stage", ({ ctx }) => ({
        stage: ctx.env.STAGE,
        maxItems: ctx.env.MAX_ITEMS,
        cached: ctx.env.CACHE.get("k"),
      }))

    const worker = cloudflare.serve(appInstance)
    const sharedEnv = {
      STAGE: "prod",
      SECRET: "super-secret",
      MAX_ITEMS: "25",
      CACHE: { get: (k: string) => `val:${k}` },
    }

    const r1 = await worker.fetch(new Request("https://api.example.com/stage"), sharedEnv)
    const r2 = await worker.fetch(new Request("https://api.example.com/stage"), sharedEnv)
    expect(await r1.json()).toEqual({ stage: "prod", maxItems: 25, cached: "val:k" })
    expect(await r2.json()).toEqual({ stage: "prod", maxItems: 25, cached: "val:k" })
    expect(validations).toBe(1)

    // Distinct env object re-validates cleanly (great for isolated tests)
    const r3 = await worker.fetch(new Request("https://api.example.com/stage"), {
      STAGE: "staging",
      SECRET: "other",
      CACHE: { get: () => "staging-val" },
    })
    expect(await r3.json()).toEqual({ stage: "staging", maxItems: 10, cached: "staging-val" })
    expect(validations).toBe(2)

    // Invalid env fails closed with 500 and never echoes secret values
    const rBad = await worker.fetch(new Request("https://api.example.com/stage"), {
      SECRET: "leaked-secret",
    })
    expect(rBad.status).toBe(500)
    expect(await rBad.text()).not.toContain("leaked-secret")
  })

  test("invalid Worker env on the first request fails closed without leaking secrets", async () => {
    const envSchema: StandardSchemaV1<
      unknown,
      { readonly STAGE: string; readonly SECRET: string }
    > = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate(input) {
          const obj = input as { STAGE?: string; SECRET?: string }
          return typeof obj?.STAGE === "string" && typeof obj?.SECRET === "string"
            ? { value: { STAGE: obj.STAGE, SECRET: obj.SECRET } }
            : { issues: [{ message: "missing required var", path: ["STAGE"] }] }
        },
      },
    }
    const worker = cloudflare.serve(
      new Hyper()
        .env({ schema: envSchema, secrets: ["SECRET"] })
        .get("/stage", ({ ctx }) => ({ stage: ctx.env.STAGE })),
    )
    const logged = spyOn(console, "error").mockImplementation(() => {})
    try {
      const res = await worker.fetch(new Request("https://api.example.com/stage"), {
        SECRET: "leaked-secret",
      })
      expect(res.status).toBe(500)
      expect(await res.text()).not.toContain("leaked-secret")
    } finally {
      logged.mockRestore()
    }
  })

  test(".env(schema) + ctx.env works on derive, decorate, and plugin before hooks", async () => {
    const envSchema: StandardSchemaV1<unknown, { readonly STAGE: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate(input) {
          const STAGE = (input as { STAGE?: string }).STAGE
          return typeof STAGE === "string"
            ? { value: { STAGE } }
            : { issues: [{ message: "missing STAGE", path: ["STAGE"] }] }
        },
      },
    }

    let beforeStage: string | null = null
    const worker = cloudflare.serve(
      new Hyper()
        .env(envSchema)
        .decorate((env) => ({ bootStage: (env as { STAGE?: string }).STAGE ?? null }))
        .derive(({ ctx, env }) => ({
          deriveEnv: (env as { STAGE?: string }).STAGE ?? null,
          deriveCtx: (ctx.env as { STAGE?: string } | undefined)?.STAGE ?? null,
        }))
        .use({
          name: "before-env",
          request: {
            before({ ctx }) {
              beforeStage = (ctx.env as { STAGE?: string } | undefined)?.STAGE ?? null
            },
          },
        })
        .get("/stage", ({ ctx }) => ({
          stage: ctx.env.STAGE,
          bootStage: ctx.bootStage,
          deriveEnv: ctx.deriveEnv,
          deriveCtx: ctx.deriveCtx,
          beforeStage,
        })),
    )

    const res = await worker.fetch(new Request("https://api.example.com/stage"), { STAGE: "prod" })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      stage: "prod",
      bootStage: "prod",
      deriveEnv: "prod",
      deriveCtx: "prod",
      beforeStage: "prod",
    })
  })

  test("mutating ctx.env cannot poison later requests that share the Worker env object", async () => {
    const envSchema: StandardSchemaV1<unknown, { readonly STAGE: string }> = {
      "~standard": {
        version: 1,
        vendor: "test",
        validate(input) {
          const STAGE = (input as { STAGE?: string }).STAGE
          return typeof STAGE === "string"
            ? { value: { STAGE } }
            : { issues: [{ message: "missing STAGE", path: ["STAGE"] }] }
        },
      },
    }
    const worker = cloudflare.serve(
      new Hyper().env(envSchema).get("/stage", ({ ctx }) => {
        const stage = ctx.env.STAGE
        try {
          ;(ctx.env as { STAGE: string }).STAGE = "mutated"
        } catch {
          // Frozen request env rejects mutation.
        }
        return { stage }
      }),
    )
    const sharedEnv = { STAGE: "prod" }
    const first = await worker.fetch(new Request("https://api.example.com/stage"), sharedEnv)
    const second = await worker.fetch(new Request("https://api.example.com/stage"), sharedEnv)
    expect(await first.json()).toEqual({ stage: "prod" })
    expect(await second.json()).toEqual({ stage: "prod" })
  })

  test("setDeferredTracker works generically for any Fetch runtime with waitUntil", async () => {
    let ran = false
    const a = new Hyper().get("/d", ({ defer }) => {
      defer(() => {
        ran = true
      })
      return { ok: true }
    })

    const promises: Promise<void>[] = []
    const req = new Request("http://local/d")
    setDeferredTracker(req, (p) => promises.push(p))
    const res = await a.fetch(req)
    expect(res.status).toBe(200)
    expect(promises.length).toBe(1)
    await Promise.all(promises)
    expect(ran).toBe(true)
  })

  test("compiled workerd bundle executes end-to-end in a real non-Bun V8 runtime (no Bun, no process, no Buffer refs)", async () => {
    const nodeBin = Bun.which("node")
    if (!nodeBin) return

    const dir = await mkdtemp(join(import.meta.dir, "../../.tmp-v8-"))
    try {
      const entry = join(dir, "worker.ts")
      await writeFile(
        entry,
        `
import { Hyper, clientIp, etag, timingSafeEqualStr } from "@hyper/core"
import { cloudflare } from "@hyper/core/cloudflare"
const api = new Hyper({ security: { headers: true } })
  .use(cloudflare<{ TENANT: string; onDefer?: (id: string) => void }>())
  .get("/ping", () => "pong")
  .get("/users/:id", ({ params, cookies, ctx, defer, req }) => {
    const prev = cookies().get("seen")
    cookies().set("seen", params.id, { httpOnly: true, sameSite: "strict" })
    defer(() => { ctx.env.onDefer?.(params.id) })
    return {
      id: params.id,
      prev,
      tenant: ctx.env.TENANT,
      ip: clientIp(req),
      tag: etag(params.id),
      eq: timingSafeEqualStr("abc", "abc") && !timingSafeEqualStr("abc", "abd"),
    }
  })
  .post("/echo", ({ body }) => ({ received: body }))
export default cloudflare.serve(api)
`,
      )
      const built = await Bun.build({
        entrypoints: [entry],
        target: "browser",
        conditions: ["workerd", "worker"],
        format: "esm",
        minify: true,
      })
      expect(built.success).toBe(true)
      const code = await built.outputs[0]!.text()
      expect(/\bBuffer\b/.test(code)).toBe(false)
      expect(/from\s*["']node:/.test(code)).toBe(false)

      const outPath = join(dir, "worker.mjs")
      await writeFile(outPath, code)

      const proc = Bun.spawnSync(
        [
          nodeBin,
          "-e",
          `
          const { default: worker } = await import(${JSON.stringify(outPath)});
          if (typeof Bun !== "undefined") throw new Error("expected non-Bun V8 runtime");
          const savedProcess = globalThis.process;
          delete globalThis.process;
          try {
            const r1 = await worker.fetch(new Request("https://edge.test/ping"), { TENANT: "acme" });
            if (r1.status !== 200 || await r1.text() !== "pong") throw new Error("ping failed");

            const deferred = [];
            const waited = [];
            const r2 = await worker.fetch(
              new Request("https://edge.test/users/42", {
                headers: { cookie: "seen=old", "cf-connecting-ip": "203.0.113.8" },
              }),
              { TENANT: "acme", onDefer: (id) => deferred.push(id) },
              { waitUntil: (p) => waited.push(p) },
            );
            const data = await r2.json();
            await Promise.all(waited);
            const setCookies = r2.headers.getSetCookie();
            if (data.id !== "42" || data.prev !== "old" || data.tenant !== "acme" || data.ip !== "203.0.113.8" || !data.eq) {
              throw new Error("bad user response: " + JSON.stringify(data));
            }
            if (deferred[0] !== "42") throw new Error("waitUntil defer did not execute");
            if (!setCookies.some((c) => c.includes("seen=42") && c.includes("HttpOnly") && c.includes("SameSite=Strict"))) {
              throw new Error("missing Set-Cookie");
            }

            const r3 = await worker.fetch(
              new Request("https://edge.test/echo", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ hello: "world" }),
              }),
              { TENANT: "acme" },
            );
            if ((await r3.json()).received.hello !== "world") throw new Error("echo failed");

            const r4 = await worker.fetch(
              new Request("https://edge.test/echo", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: '{"__proto__":{"polluted":true}}',
              }),
              { TENANT: "acme" },
            );
            if (r4.status !== 400) throw new Error("proto guard failed");
          } finally {
            globalThis.process = savedProcess;
          }
          `,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      expect(proc.exitCode, proc.stderr.toString()).toBe(0)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  test("executes inside real Cloudflare workerd (Miniflare) with zero nodejs_compat flags", async () => {
    let mfMod:
      | {
          Miniflare: new (opts: unknown) => {
            ready: Promise<URL>
            dispose(): Promise<void>
          }
          convertV4MiniflareOptions: (opts: unknown) => unknown
        }
      | undefined
    try {
      mfMod = (await import("miniflare")) as unknown as typeof mfMod
    } catch {
      return
    }
    if (!mfMod?.Miniflare || !mfMod.convertV4MiniflareOptions) return

    const dir = await mkdtemp(join(process.cwd(), "packages/core/.tmp-workerd-live-"))
    try {
      const entry = join(dir, "worker.ts")
      await writeFile(
        entry,
        `
import { Hyper, clientIp, etag, sse, timingSafeEqualStr } from "@hyper/core"
import { cloudflare } from "@hyper/core/cloudflare"

interface KvLike {
  put(key: string, value: string): Promise<void>
  get(key: string): Promise<string | null>
}

const api = new Hyper({ security: { headers: true } })
  .use(cloudflare<{ TENANT: string; KV: KvLike }>())
  .get("/ping", () => "pong")
  .get("/files/:name.:ext", ({ params }) => ({ name: params.name, ext: params.ext }))
  .get("/users/:id", ({ params, cookies, ctx, defer, req }) => {
    const prev = cookies().get("seen")
    cookies().set("seen", params.id, { httpOnly: true, sameSite: "strict" })
    defer(() => ctx.env.KV.put("seen:" + params.id, ctx.env.TENANT))
    return {
      id: params.id,
      prev,
      tenant: ctx.env.TENANT,
      ip: clientIp(req),
      tag: etag(params.id),
      eq: timingSafeEqualStr("abc", "abc") && !timingSafeEqualStr("abc", "abd"),
    }
  })
  .get("/kv/:id", async ({ params, ctx }) => ({ val: await ctx.env.KV.get("seen:" + params.id) }))
  .get("/stream", () =>
    sse(
      (async function* () {
        yield { event: "msg", data: "hello-edge" }
      })(),
      { keepAliveMs: 0 },
    ),
  )
  .post("/echo", ({ body }) => ({ received: body }))

export default cloudflare.serve(api)
`,
      )
      const built = await Bun.build({
        entrypoints: [entry],
        target: "browser",
        conditions: ["workerd", "worker"],
        format: "esm",
        minify: true,
      })
      expect(built.success).toBe(true)
      const script = await built.outputs[0]!.text()

      const mf = new mfMod.Miniflare(
        mfMod.convertV4MiniflareOptions({
          modules: true,
          script,
          compatibilityDate: "2026-01-01",
          bindings: { TENANT: "real-workerd-acme" },
          kvNamespaces: ["KV"],
        }),
      )
      try {
        const base = (await mf.ready).toString().replace(/\/$/, "")

        const r1 = await fetch(`${base}/ping`)
        expect(r1.status).toBe(200)
        expect(await r1.text()).toBe("pong")
        expect(r1.headers.get("x-content-type-options")).toBe("nosniff")

        const rMixed = await fetch(`${base}/files/report.pdf`)
        expect(rMixed.status).toBe(200)
        expect(await rMixed.json()).toEqual({ name: "report", ext: "pdf" })

        const r2 = await fetch(`${base}/users/99`, {
          headers: { cookie: "seen=prev", "cf-connecting-ip": "203.0.113.42" },
        })
        expect(r2.status).toBe(200)
        expect(await r2.json()).toMatchObject({
          id: "99",
          prev: "prev",
          tenant: "real-workerd-acme",
          ip: "203.0.113.42",
          eq: true,
        })
        expect(r2.headers.getSetCookie()).toEqual(["seen=99; Path=/; HttpOnly; SameSite=Strict"])

        await Bun.sleep(60)
        const rKv = await fetch(`${base}/kv/99`)
        expect(await rKv.json()).toEqual({ val: "real-workerd-acme" })

        const rStream = await fetch(`${base}/stream`)
        expect(rStream.status).toBe(200)
        expect(rStream.headers.get("content-type")).toContain("text/event-stream")
        expect(await rStream.text()).toContain("event: msg\ndata: hello-edge\n\n")

        const rProto = await fetch(`${base}/echo`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: '{"__proto__":{"polluted":true}}',
        })
        expect(rProto.status).toBe(400)
      } finally {
        await mf.dispose()
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
