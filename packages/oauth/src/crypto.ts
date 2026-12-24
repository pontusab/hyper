/**
 * Cryptographic primitives for OAuth 2.1 / OIDC transactions:
 *   - PKCE S256 verifier + challenge (RFC 7636)
 *   - CSPRNG `state` and `nonce` tokens
 *   - HMAC-SHA256 signed transaction cookies with constant-time verification
 *   - Safe relative `returnTo` sanitization (blocks open redirects)
 */

import { createHash, createHmac, randomBytes } from "node:crypto"
import { timingSafeEqualStr } from "@hyper/core"

export const MIN_OAUTH_SECRET_BYTES = 32

export function validateOAuthSecret(
  secret: string | undefined,
  opts: { readonly allowShort?: boolean } = {},
): void {
  const bytes = secret === undefined ? 0 : Buffer.byteLength(secret, "utf8")
  if (bytes === 0) {
    throw new Error(
      "@hyper/oauth: cookieSecret must not be empty. " +
        "Why: an empty HMAC secret lets anyone forge OAuth transaction cookies. " +
        "Fix: pass a non-empty 32+ byte secret (e.g. `openssl rand -base64 48`).",
    )
  }
  if (opts.allowShort) return
  if (bytes < MIN_OAUTH_SECRET_BYTES) {
    throw new Error(
      `@hyper/oauth: cookieSecret is ${bytes} bytes; minimum is ${MIN_OAUTH_SECRET_BYTES}. ` +
        "Why: short HMAC secrets let attackers forge OAuth transaction cookies and bypass CSRF/PKCE checks. " +
        "Fix: pass a 32+ byte secret (e.g. `openssl rand -base64 48`) or set `allowShortSecret: true` for local tests.",
    )
  }
}

export function isLoopbackUrl(url: URL): boolean {
  return (
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "[::1]" ||
    url.hostname === "::1"
  )
}

export function assertSecureUrl(
  raw: string,
  label: string,
  opts: { readonly allowInsecureHttp?: boolean | undefined } = {},
): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`@hyper/oauth: ${label} must be a valid absolute URL (got "${raw}").`)
  }
  if (url.protocol === "https:") return url
  if (url.protocol === "http:" && (opts.allowInsecureHttp || isLoopbackUrl(url))) {
    return url
  }
  throw new Error(
    `@hyper/oauth: ${label} must use https:// (got "${raw}"). ` +
      "Why: OAuth authorization codes and tokens sent over plaintext HTTP can be intercepted. " +
      "Fix: use an https:// URL, or pass `allowInsecureHttp: true` for non-loopback local testing.",
  )
}

export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url")
}

export function createPkcePair(): { readonly verifier: string; readonly challenge: string } {
  const verifier = randomToken(32)
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url")
  return { verifier, challenge }
}

export interface TransactionPayload {
  readonly provider: string
  readonly state: string
  readonly verifier: string
  readonly nonce: string
  readonly returnTo?: string
  readonly exp: number
}

export function signTransaction(payload: TransactionPayload, secretBuf: Buffer): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url")
  const sig = createHmac("sha256", secretBuf).update(encoded).digest("base64url")
  return `${encoded}.${sig}`
}

export function verifyTransaction(raw: string, secretBuf: Buffer): TransactionPayload | null {
  const dot = raw.indexOf(".")
  if (dot <= 0 || dot !== raw.lastIndexOf(".")) return null
  const encoded = raw.slice(0, dot)
  const providedSig = raw.slice(dot + 1)
  if (!encoded || !providedSig) return null

  const expectedSig = createHmac("sha256", secretBuf).update(encoded).digest("base64url")
  if (!timingSafeEqualStr(providedSig, expectedSig)) return null

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as unknown
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>
    if (
      typeof obj.provider !== "string" ||
      typeof obj.state !== "string" ||
      typeof obj.verifier !== "string" ||
      typeof obj.nonce !== "string" ||
      typeof obj.exp !== "number"
    ) {
      return null
    }
    if (Date.now() > obj.exp) return null
    if (obj.returnTo !== undefined && typeof obj.returnTo !== "string") return null
    return {
      provider: obj.provider,
      state: obj.state,
      verifier: obj.verifier,
      nonce: obj.nonce,
      ...(obj.returnTo !== undefined && { returnTo: obj.returnTo }),
      exp: obj.exp,
    }
  } catch {
    return null
  }
}

export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.get("cookie")
  if (!header) return null
  const parts = header.split(";")
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!.trim()
    const eq = part.indexOf("=")
    if (eq === -1) continue
    if (part.slice(0, eq).trim() === name) {
      return part.slice(eq + 1).trim()
    }
  }
  return null
}

function hasControlChars(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

/**
 * Only allow same-origin relative paths (e.g. `/dashboard?tab=1`).
 * Rejects protocol-relative URLs (`//evil.com`), backslashes (`/\evil.com`),
 * absolute URLs (`https://evil.com`), and ASCII control characters (`0x00-0x1f`, `0x7f`).
 */
export function sanitizeReturnTo(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback
  if (raw.length > 2048) return fallback
  if (hasControlChars(raw) || raw.includes("\\")) return fallback
  if (!raw.startsWith("/") || raw.startsWith("//")) return fallback
  try {
    const parsed = new URL(raw, "https://hyper.invalid")
    if (parsed.origin !== "https://hyper.invalid") return fallback
  } catch {
    return fallback
  }
  return raw
}

/**
 * Validate a developer-configured redirect target (`successRedirect`, `errorRedirect`,
 * `logoutRedirect`). Accepts either a safe relative path (`"/dashboard"`) or an
 * explicit HTTPS URL (or loopback HTTP / `allowInsecureHttp`).
 */
export function validateRedirectTarget(
  raw: string,
  label: string,
  opts: { readonly allowInsecureHttp?: boolean | undefined } = {},
): string {
  if (hasControlChars(raw)) {
    throw new Error(`@hyper/oauth: ${label} must not contain control characters.`)
  }
  if (raw.startsWith("/")) {
    const safe = sanitizeReturnTo(raw, "")
    if (!safe) {
      throw new Error(`@hyper/oauth: ${label} must be a safe relative path (got "${raw}").`)
    }
    return safe
  }
  return assertSecureUrl(raw, label, opts).href
}
