/**
 * @hyper/webhook — zero-dependency HMAC webhook signature verification.
 *
 * Built-in presets for:
 *   - `"stripe"`   — `stripe-signature` (`t=...,v1=...`), HMAC-SHA256 hex
 *   - `"github"`   — `x-hub-signature-256` (`sha256=...`), HMAC-SHA256 hex
 *   - `"slack"`    — `x-slack-signature` (`v0=...`) + `x-slack-request-timestamp`
 *   - `"standard"` — Standard Webhooks / Svix (`webhook-id`, `webhook-timestamp`, `webhook-signature`)
 *   - `"hmac"`     — Generic configurable HMAC-SHA256 / HMAC-SHA512 verifier
 *
 * Use `webhook({ path: "/webhooks/stripe", provider: "stripe", secret })`
 * to verify exact raw wire bytes in `preRoute` before body parsing (preventing
 * unauthenticated JSON parsing DoS and guaranteeing byte-exact HMAC checks).
 */

import { createHmac, timingSafeEqual } from "node:crypto"
import {
  type HyperPlugin,
  type Middleware,
  type TypedMiddleware,
  type TypedResponse,
  originalRequest,
  readBytesBody,
  requestPathname,
  tagMiddleware,
} from "@hyper/core"

export type WebhookProvider = "stripe" | "github" | "slack" | "standard" | "hmac"

export interface VerifiedWebhook {
  readonly provider: WebhookProvider
  readonly rawBody: Uint8Array
  readonly text: string
  readonly timestamp?: number
  readonly id?: string
  json<T = unknown>(): T
}

export interface WebhookConfig {
  /** Provider preset. Default: `"hmac"`. */
  readonly provider?: WebhookProvider
  /** Signing secret or array of secrets (for zero-downtime key rotation). */
  readonly secret: string | readonly string[]
  /** Replay-protection window in seconds for timestamped webhooks. Default: 300 (5 min). `0` disables. */
  readonly toleranceSec?: number
  /** Custom signature header name (only for `provider: "hmac"`). Default: `"x-signature-256"`. */
  readonly header?: string
  /** Signature prefix stripped before comparison (for `provider: "hmac"`). Default: `""`. */
  readonly prefix?: string
  /** HMAC digest algorithm (for `provider: "hmac"`). Default: `"sha256"`. */
  readonly algorithm?: "sha256" | "sha512"
  /** Signature encoding (for `provider: "hmac"`). Default: `"hex"`. */
  readonly encoding?: "hex" | "base64"
  /** Optional clock override (epoch seconds) for deterministic tests. */
  readonly nowSec?: () => number
  /** Largest payload read before its signature is checked. Default: 1 MiB. */
  readonly maxBytes?: number
}

export interface WebhookPluginConfig extends WebhookConfig {
  /**
   * Route path(s) or predicate guarded by this webhook verifier
   * (e.g. `"/webhooks/stripe"` or `(pathname, req) => pathname.startsWith("/webhooks/")`).
   */
  readonly path: string | readonly string[] | ((pathname: string, req: Request) => boolean)
  /** HTTP methods verified. Default: `["POST"]`. */
  readonly methods?: readonly string[]
}

declare module "@hyper/core" {
  interface AppContext {
    readonly webhook?: VerifiedWebhook
  }
}

export interface WebhookVerifyResult {
  readonly ok: boolean
  readonly code?:
    "missing_signature" | "invalid_signature" | "invalid_timestamp" | "timestamp_expired"
  readonly timestamp?: number
  readonly id?: string
}

let cachedInvalidInit: ResponseInit | null = null

function getInvalidInit(): ResponseInit {
  return (cachedInvalidInit ??= {
    status: 401,
    headers: new Headers({ "content-type": "application/json" }),
  })
}

let utf8Decoder: TextDecoder | null = null
let utf8Encoder: TextEncoder | null = null

function getUtf8Decoder(): TextDecoder {
  return (utf8Decoder ??= new TextDecoder())
}

function getUtf8Encoder(): TextEncoder {
  return (utf8Encoder ??= new TextEncoder())
}

const VERIFIED_BY_REQ = /* @__PURE__ */ new WeakMap<Request, VerifiedWebhook>()

function constantTimeCompareBuffer(a: Buffer, b: Buffer): boolean {
  if (a.byteLength !== b.byteLength) return false
  return timingSafeEqual(a, b)
}

function decodeSig(sig: string, encoding: "hex" | "base64"): Buffer | null {
  if (encoding === "hex") {
    if (sig.length === 0 || (sig.length & 1) === 1 || !/^[0-9a-fA-F]+$/.test(sig)) return null
    return Buffer.from(sig, "hex")
  }
  if (sig.length === 0) return null
  return Buffer.from(sig, "base64")
}

function checkTimestamp(ts: number, toleranceSec: number, nowSec: number): boolean {
  if (!Number.isFinite(ts) || ts <= 0) return false
  if (toleranceSec <= 0) return true
  return Math.abs(nowSec - ts) <= toleranceSec
}

function normalizeStandardSecret(secret: string): Buffer {
  // Supabase shows its secrets as `v1,whsec_…`.
  const raw = secret.replace(/^(v1,)?whsec_/, "")
  return Buffer.from(raw, "base64")
}

/** Throws at boot for a missing or empty secret. */
export function assertValidSecrets({ secret, provider }: WebhookConfig): void {
  const secrets = typeof secret === "string" ? [secret] : secret
  const isEmpty = (s: string): boolean =>
    !s || (provider === "standard" && normalizeStandardSecret(s).byteLength === 0)
  if (!secrets || secrets.length === 0 || secrets.some(isEmpty)) {
    throw new Error(
      "@hyper/webhook: `secret` must be a non-empty string or array of non-empty strings. " +
        "Why: empty webhook secrets allow anyone to forge events. " +
        "Fix: pass your provider's signing secret (e.g. `process.env.STRIPE_WEBHOOK_SECRET!`).",
    )
  }
}

function createVerifiedWebhook(
  provider: WebhookProvider,
  rawBody: Uint8Array,
  result: WebhookVerifyResult,
): VerifiedWebhook {
  let textCache: string | null = null
  const getText = (): string => {
    if (textCache === null) textCache = getUtf8Decoder().decode(rawBody)
    return textCache
  }
  return {
    provider,
    rawBody,
    get text(): string {
      return getText()
    },
    ...(result.timestamp !== undefined && { timestamp: result.timestamp }),
    ...(result.id !== undefined && { id: result.id }),
    json<T = unknown>(): T {
      return JSON.parse(getText()) as T
    },
  }
}

/**
 * Pure verification helper usable outside middleware (e.g. queue workers or tests).
 */
export function verifyWebhookSignature(
  headers: Headers,
  rawBody: Uint8Array,
  config: WebhookConfig,
): WebhookVerifyResult {
  assertValidSecrets(config)
  const provider = config.provider ?? "hmac"
  const secrets = typeof config.secret === "string" ? [config.secret] : config.secret
  const toleranceSec = config.toleranceSec ?? 300
  const nowSec = config.nowSec ? config.nowSec() : Math.floor(Date.now() / 1000)

  if (provider === "stripe") {
    const header = headers.get("stripe-signature")
    if (!header) return { ok: false, code: "missing_signature" }
    let ts = -1
    const v1Sigs: string[] = []
    for (const part of header.split(",")) {
      const eq = part.indexOf("=")
      if (eq === -1) continue
      const k = part.slice(0, eq).trim()
      const v = part.slice(eq + 1).trim()
      if (k === "t") ts = Number(v)
      else if (k === "v1") v1Sigs.push(v)
    }
    if (!Number.isFinite(ts) || ts <= 0) return { ok: false, code: "invalid_timestamp" }
    if (!checkTimestamp(ts, toleranceSec, nowSec)) return { ok: false, code: "timestamp_expired" }
    if (v1Sigs.length === 0) return { ok: false, code: "missing_signature" }

    const prefixBuf = Buffer.from(`${ts}.`, "utf8")
    for (let s = 0; s < secrets.length; s++) {
      const expected = createHmac("sha256", secrets[s]!).update(prefixBuf).update(rawBody).digest()
      for (let i = 0; i < v1Sigs.length; i++) {
        const candidate = decodeSig(v1Sigs[i]!, "hex")
        if (candidate !== null && constantTimeCompareBuffer(expected, candidate)) {
          return { ok: true, timestamp: ts }
        }
      }
    }
    return { ok: false, code: "invalid_signature" }
  }

  if (provider === "github") {
    const header = headers.get("x-hub-signature-256")
    if (!header) return { ok: false, code: "missing_signature" }
    const hex = header.startsWith("sha256=") ? header.slice(7) : header
    const candidate = decodeSig(hex, "hex")
    if (candidate === null) return { ok: false, code: "invalid_signature" }

    for (let s = 0; s < secrets.length; s++) {
      const expected = createHmac("sha256", secrets[s]!).update(rawBody).digest()
      if (constantTimeCompareBuffer(expected, candidate)) {
        const id = headers.get("x-github-delivery") ?? undefined
        return { ok: true, ...(id !== undefined && { id }) }
      }
    }
    return { ok: false, code: "invalid_signature" }
  }

  if (provider === "slack") {
    const sig = headers.get("x-slack-signature")
    const tsRaw = headers.get("x-slack-request-timestamp")
    if (!sig || !tsRaw) return { ok: false, code: "missing_signature" }
    const ts = Number(tsRaw)
    if (!Number.isFinite(ts) || ts <= 0) return { ok: false, code: "invalid_timestamp" }
    if (!checkTimestamp(ts, toleranceSec, nowSec)) return { ok: false, code: "timestamp_expired" }

    const hex = sig.startsWith("v0=") ? sig.slice(3) : sig
    const candidate = decodeSig(hex, "hex")
    if (candidate === null) return { ok: false, code: "invalid_signature" }

    const prefixBuf = Buffer.from(`v0:${tsRaw}:`, "utf8")
    for (let s = 0; s < secrets.length; s++) {
      const expected = createHmac("sha256", secrets[s]!).update(prefixBuf).update(rawBody).digest()
      if (constantTimeCompareBuffer(expected, candidate)) {
        return { ok: true, timestamp: ts }
      }
    }
    return { ok: false, code: "invalid_signature" }
  }

  if (provider === "standard") {
    const id = headers.get("webhook-id") ?? headers.get("svix-id")
    const tsRaw = headers.get("webhook-timestamp") ?? headers.get("svix-timestamp")
    const sigHeader = headers.get("webhook-signature") ?? headers.get("svix-signature")
    if (!id || !tsRaw || !sigHeader) return { ok: false, code: "missing_signature" }
    const ts = Number(tsRaw)
    if (!Number.isFinite(ts) || ts <= 0) return { ok: false, code: "invalid_timestamp" }
    if (!checkTimestamp(ts, toleranceSec, nowSec)) return { ok: false, code: "timestamp_expired" }

    const v1Sigs: string[] = []
    for (const token of sigHeader.split(/\s+/)) {
      const comma = token.indexOf(",")
      if (comma === -1) continue
      if (token.slice(0, comma) === "v1") {
        v1Sigs.push(token.slice(comma + 1))
      }
    }
    if (v1Sigs.length === 0) return { ok: false, code: "missing_signature" }

    const prefixBuf = Buffer.from(`${id}.${tsRaw}.`, "utf8")
    for (let s = 0; s < secrets.length; s++) {
      const keyBuf = normalizeStandardSecret(secrets[s]!)
      const expected = createHmac("sha256", keyBuf).update(prefixBuf).update(rawBody).digest()
      for (let i = 0; i < v1Sigs.length; i++) {
        const candidate = decodeSig(v1Sigs[i]!, "base64")
        if (candidate !== null && constantTimeCompareBuffer(expected, candidate)) {
          return { ok: true, timestamp: ts, id }
        }
      }
    }
    return { ok: false, code: "invalid_signature" }
  }

  // Generic HMAC
  const headerName = (config.header ?? "x-signature-256").toLowerCase()
  const rawSig = headers.get(headerName)
  if (!rawSig) return { ok: false, code: "missing_signature" }
  const prefix = config.prefix ?? ""
  if (prefix && !rawSig.startsWith(prefix)) return { ok: false, code: "invalid_signature" }
  const sigVal = prefix ? rawSig.slice(prefix.length) : rawSig
  const alg = config.algorithm ?? "sha256"
  const enc = config.encoding ?? "hex"
  const candidate = decodeSig(sigVal, enc)
  if (candidate === null) return { ok: false, code: "invalid_signature" }

  for (let s = 0; s < secrets.length; s++) {
    const expected = createHmac(alg, secrets[s]!).update(rawBody).digest()
    if (constantTimeCompareBuffer(expected, candidate)) {
      return { ok: true }
    }
  }
  return { ok: false, code: "invalid_signature" }
}

function compilePathMatcher(
  path: WebhookPluginConfig["path"],
): (pathname: string, req: Request) => boolean {
  if (typeof path === "function") return (p, req) => path(decodePath(p), req)
  // Guard both forms, so a trailing slash in the config can't leave the route unverified.
  const trim = (p: string): string => (p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p)
  const paths = typeof path === "string" ? [path] : path
  const pattern = paths.find((p) => /[:*]/.test(p))
  if (pattern !== undefined) {
    // Compared literally it would match nothing, so every payload would go unverified.
    throw new TypeError(
      `webhook: \`path\` can't contain route patterns, got "${pattern}". Use a function instead, such as \`(path) => path.startsWith("/webhooks/")\`.`,
    )
  }
  const set = new Set(paths.map(trim))
  return (p) => set.has(trim(decodePath(p)))
}

/**
 * Decode each `/`-delimited segment independently to match `@hyper/core`'s `Router.decodeSeg()`,
 * so a malformed `%XX` byte in one segment cannot prevent decoding of another segment.
 */
function decodePath(pathname: string): string {
  if (pathname.indexOf("%") === -1) return pathname
  return pathname
    .split("/")
    .map((seg) => {
      if (seg.indexOf("%") === -1) return seg
      try {
        return decodeURIComponent(seg)
      } catch {
        return seg
      }
    })
    .join("/")
}

/**
 * Verify webhook signatures and set `ctx.webhook`. Forged payloads get a `401`.
 *
 * With `path`, returns a plugin that checks the exact bytes received, before the
 * body is parsed. This is the recommended form. Without it, returns middleware
 * for a single route. JSON bodies are already parsed by then, so it checks a
 * re-serialized copy, which can reject a valid signature.
 */
export function webhook(config: WebhookPluginConfig): HyperPlugin
export function webhook(config: WebhookConfig): TypedMiddleware<
  TypedResponse<
    401,
    {
      readonly error: "invalid_webhook"
      readonly code:
        "missing_signature" | "invalid_signature" | "invalid_timestamp" | "timestamp_expired"
    }
  >,
  { readonly webhook: VerifiedWebhook }
>
export function webhook(config: WebhookConfig | WebhookPluginConfig):
  | HyperPlugin
  | TypedMiddleware<
      TypedResponse<
        401,
        {
          readonly error: "invalid_webhook"
          readonly code:
            "missing_signature" | "invalid_signature" | "invalid_timestamp" | "timestamp_expired"
        }
      >,
      { readonly webhook: VerifiedWebhook }
    > {
  return "path" in config ? webhookAtPath(config) : webhookMiddleware(config)
}

function webhookAtPath(config: WebhookPluginConfig): HyperPlugin {
  if (config.path === undefined) {
    // Matching nothing would let every payload through unverified.
    throw new TypeError(
      "webhook: `path` is undefined. Set it, or leave it out for route middleware.",
    )
  }
  assertValidSecrets(config)
  const provider = config.provider ?? "hmac"
  const matchPath = compilePathMatcher(config.path)
  const methods = new Set((config.methods ?? ["POST"]).map((m) => m.toUpperCase()))

  return {
    name: "@hyper/webhook",
    request: {
      async preRoute({ req }) {
        if (!methods.has(req.method)) return undefined
        const pathname = requestPathname(req)
        if (!matchPath(pathname, req)) return undefined

        const rawBody = await readBytesBody(
          req.clone(),
          config.maxBytes === undefined ? {} : { maxBytes: config.maxBytes },
        )
        const result = verifyWebhookSignature(req.headers, rawBody, config)
        if (!result.ok) {
          return new Response(
            `{"error":"invalid_webhook","code":${JSON.stringify(result.code ?? "invalid_signature")}}`,
            getInvalidInit(),
          )
        }
        VERIFIED_BY_REQ.set(req, createVerifiedWebhook(provider, rawBody, result))
        return undefined
      },
      before({ req, ctx }) {
        const verified = VERIFIED_BY_REQ.get(req)
        if (verified !== undefined) {
          ;(ctx as { webhook?: VerifiedWebhook }).webhook = verified
        }
      },
    },
  }
}

function webhookMiddleware(config: WebhookConfig): Middleware {
  assertValidSecrets(config)
  const provider = config.provider ?? "hmac"

  const mw: Middleware = async ({ ctx, input, req, next }) => {
    let preVerified = VERIFIED_BY_REQ.get(req)
    if (preVerified === undefined) {
      const root = originalRequest(req)
      if (root !== req) preVerified = VERIFIED_BY_REQ.get(root)
    }
    if (preVerified !== undefined) {
      ;(ctx as { webhook?: VerifiedWebhook }).webhook = preVerified
      return next()
    }

    let rawBody: Uint8Array
    if (!req.bodyUsed) {
      rawBody = await readBytesBody(
        req.clone(),
        config.maxBytes === undefined ? {} : { maxBytes: config.maxBytes },
      )
    } else {
      const body = (input as { body?: unknown } | undefined)?.body
      if (typeof body === "string") {
        rawBody = getUtf8Encoder().encode(body)
      } else if (body instanceof Uint8Array) {
        rawBody = body
      } else if (body !== undefined) {
        rawBody = getUtf8Encoder().encode(JSON.stringify(body))
      } else {
        rawBody = new Uint8Array(0)
      }
    }

    const result = verifyWebhookSignature(req.headers, rawBody, config)
    if (!result.ok) {
      return new Response(
        `{"error":"invalid_webhook","code":${JSON.stringify(result.code ?? "invalid_signature")}}`,
        getInvalidInit(),
      )
    }

    ;(ctx as { webhook?: VerifiedWebhook }).webhook = createVerifiedWebhook(
      provider,
      rawBody,
      result,
    )
    return next()
  }
  return tagMiddleware(mw, "@hyper/webhook")
}

export { webhookEvents } from "./events.ts"
export type {
  SignedWebhookEventsConfig,
  VerifiedDelivery,
  WebhookEvent,
  WebhookEventArgs,
  WebhookEventsConfig,
  WebhookHandlers,
} from "./events.ts"
