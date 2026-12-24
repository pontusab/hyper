/**
 * @hyper/csp — Content-Security-Policy + strict-by-default siblings.
 *
 * Most Hyper deployments serve JSON APIs and never render HTML, so the
 * default policy is extremely restrictive:
 *
 *   default-src 'none'; frame-ancestors 'none'; base-uri 'none';
 *   form-action 'none'; object-src 'none'; upgrade-insecure-requests
 *
 * Consumers that serve HTML can provide a tighter HTML-shaped policy
 * using `csp({ directives: {...} })`. Per-response nonces are minted
 * when `nonce: true` is set — the handler can read the nonce from
 * `ctx.cspNonce` and inject it into inline `<script>` tags.
 */

import { randomBytes } from "node:crypto"
import type { HyperPlugin } from "@hyper/core"

export interface CspConfig {
  /** Emit `Content-Security-Policy-Report-Only` instead of the enforcing header. */
  readonly reportOnly?: boolean
  /** Whether to add a fresh per-response nonce to script-src/style-src. */
  readonly nonce?: boolean
  /** Key-value directive map. Values are arrays of allowed sources. */
  readonly directives?: Partial<Record<CspDirective, readonly string[]>>
  /** Report endpoint; if set, emits `report-to` + a Report-To header stub. */
  readonly reportUri?: string
  /** Extra response headers. */
  readonly headers?: {
    readonly permissionsPolicy?: string
    readonly referrerPolicy?: string
    readonly crossOriginEmbedderPolicy?: "require-corp" | "unsafe-none" | "credentialless"
    readonly crossOriginOpenerPolicy?: "same-origin" | "same-origin-allow-popups" | "unsafe-none"
    readonly crossOriginResourcePolicy?: "same-site" | "same-origin" | "cross-origin"
  }
}

export type CspDirective =
  | "default-src"
  | "base-uri"
  | "connect-src"
  | "font-src"
  | "form-action"
  | "frame-ancestors"
  | "frame-src"
  | "img-src"
  | "manifest-src"
  | "media-src"
  | "object-src"
  | "script-src"
  | "script-src-elem"
  | "script-src-attr"
  | "style-src"
  | "style-src-elem"
  | "style-src-attr"
  | "worker-src"
  | "upgrade-insecure-requests"
  | "block-all-mixed-content"

const API_DEFAULT: Partial<Record<CspDirective, readonly string[]>> = {
  "default-src": ["'none'"],
  "frame-ancestors": ["'none'"],
  "base-uri": ["'none'"],
  "form-action": ["'none'"],
  "object-src": ["'none'"],
  "upgrade-insecure-requests": [],
}

declare module "@hyper/core" {
  interface AppContext {
    readonly cspNonce?: string
  }
}

export function csp(config: CspConfig = {}): HyperPlugin {
  const directives: Record<string, readonly string[]> = {
    ...API_DEFAULT,
    ...(config.directives as Record<string, readonly string[]> | undefined),
  }
  if (config.reportUri) {
    if (/[\r\n\0]/.test(config.reportUri)) {
      throw new Error("@hyper/csp: `reportUri` must not contain control characters.")
    }
    directives["report-uri"] = [config.reportUri]
  }
  for (const name in directives) {
    if (name.length === 0 || /[\r\n\0;\s]/.test(name)) {
      throw new Error(
        `@hyper/csp: directive name "${name}" contains an invalid character (CR, LF, NUL, ';', or whitespace).`,
      )
    }
    const values = directives[name]!
    for (let i = 0; i < values.length; i++) {
      if (/[\r\n\0;]/.test(values[i]!)) {
        throw new Error(
          `@hyper/csp: directive "${name}" contains an invalid character (CR, LF, NUL, or ';').`,
        )
      }
    }
  }
  const extraHeaders = config.headers
  const permissionsPolicy = extraHeaders?.permissionsPolicy
  const referrerPolicy = extraHeaders?.referrerPolicy
  if (permissionsPolicy !== undefined && /[\r\n\0]/.test(permissionsPolicy)) {
    throw new Error("@hyper/csp: `permissionsPolicy` must not contain control characters.")
  }
  if (referrerPolicy !== undefined && /[\r\n\0]/.test(referrerPolicy)) {
    throw new Error("@hyper/csp: `referrerPolicy` must not contain control characters.")
  }
  const header = config.reportOnly
    ? "content-security-policy-report-only"
    : "content-security-policy"
  const useNonce = config.nonce === true
  const reportToValue = config.reportUri
    ? JSON.stringify({ group: "csp", max_age: 10886400, endpoints: [{ url: config.reportUri }] })
    : null

  // Pre-serialize constant CSP directives once at boot (also used on preRoute/404 when no nonce was minted).
  const staticValue = serialize(directives)

  // In nonce mode, pre-serialize static directives and script-src/style-src prefixes once.
  let nonceStaticPrefix = ""
  let scriptBase = ""
  let styleBase = ""
  if (useNonce) {
    const restParts: string[] = []
    for (const name in directives) {
      if (name === "script-src" || name === "style-src") continue
      const values = directives[name]!
      restParts.push(values.length === 0 ? name : `${name} ${values.join(" ")}`)
    }
    nonceStaticPrefix = restParts.join("; ")
    const sVals = directives["script-src"]
    scriptBase = sVals && sVals.length > 0 ? `script-src ${sVals.join(" ")} ` : "script-src "
    const stVals = directives["style-src"]
    styleBase = stVals && stVals.length > 0 ? `style-src ${stVals.join(" ")} ` : "style-src "
  }

  const coep = extraHeaders?.crossOriginEmbedderPolicy
  const coop = extraHeaders?.crossOriginOpenerPolicy
  const corp = extraHeaders?.crossOriginResourcePolicy

  const nonces = new WeakMap<Request, string>()
  const onResponse: NonNullable<NonNullable<HyperPlugin["request"]>["onResponse"]> = ({
    req,
    res,
  }) => {
    const rh = res.headers
    if (useNonce) {
      const n = nonces.get(req)
      if (n) {
        const nonceTok = `'nonce-${n}'`
        const dyn = `${scriptBase}${nonceTok}; ${styleBase}${nonceTok}`
        rh.set(header, nonceStaticPrefix ? `${nonceStaticPrefix}; ${dyn}` : dyn)
      } else if (staticValue) {
        rh.set(header, staticValue)
      }
    } else if (staticValue) {
      rh.set(header, staticValue)
    }
    if (reportToValue !== null && !rh.has("report-to")) {
      rh.set("report-to", reportToValue)
    }
    if (permissionsPolicy) rh.set("permissions-policy", permissionsPolicy)
    if (referrerPolicy) rh.set("referrer-policy", referrerPolicy)
    if (coep) rh.set("cross-origin-embedder-policy", coep)
    if (coop) rh.set("cross-origin-opener-policy", coop)
    if (corp) rh.set("cross-origin-resource-policy", corp)
  }

  return {
    name: "@hyper/csp",
    request: useNonce
      ? {
          before({ req, ctx }) {
            const nonce = randomNonce()
            nonces.set(req, nonce)
            ;(ctx as { cspNonce?: string }).cspNonce = nonce
          },
          onResponse,
        }
      : { onResponse },
  }
}

function serialize(directives: Record<string, readonly string[]>): string {
  const parts: string[] = []
  for (const name in directives) {
    const values = directives[name]!
    parts.push(values.length === 0 ? name : `${name} ${values.join(" ")}`)
  }
  return parts.join("; ")
}

function randomNonce(): string {
  return randomBytes(16).toString("base64url")
}
