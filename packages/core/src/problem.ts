/**
 * RFC 9457 Problem Details (`application/problem+json`) helpers and custom
 * error formatter contract for `@hyper/core`.
 */

import type { HyperError } from "./error.ts"
import { DEFAULT_RESPONSE_HEADERS } from "./security.ts"
import { extractPathname } from "./url.ts"

const PROBLEM_CONTENT_TYPE = "application/problem+json; charset=utf-8"

const PROBLEM_HEADERS: Headers = new Headers({
  "content-type": PROBLEM_CONTENT_TYPE,
  ...DEFAULT_RESPONSE_HEADERS,
})

const STATUS_TITLES: Readonly<Record<number, string>> = {
  400: "Bad Request",
  401: "Unauthorized",
  402: "Payment Required",
  403: "Forbidden",
  404: "Not Found",
  405: "Method Not Allowed",
  406: "Not Acceptable",
  408: "Request Timeout",
  409: "Conflict",
  410: "Gone",
  413: "Payload Too Large",
  415: "Unsupported Media Type",
  422: "Unprocessable Content",
  426: "Upgrade Required",
  429: "Too Many Requests",
  500: "Internal Server Error",
  501: "Not Implemented",
  502: "Bad Gateway",
  503: "Service Unavailable",
  504: "Gateway Timeout",
}

/**
 * Formats an already-sanitized `HyperError` into an HTTP `Response`.
 * Unknown thrown errors are converted to a generic 500 `HyperError` before
 * reaching this callback so internal details never leak to clients.
 */
export type ErrorFormatter = (error: HyperError, req?: Request) => Response

export interface ProblemJsonOptions {
  /**
   * Optional base URI prepended to `error.code` for the RFC 9457 `type` field
   * (e.g. `"https://api.example.com/errors"` -> `"https://api.example.com/errors/validation_failed"`).
   * Defaults to `"about:blank"` (RFC 9457 §4.2.1).
   */
  readonly typeBase?: string
  /**
   * Populate RFC 9457 `instance` with the request pathname (never query string).
   * Default: `true`.
   */
  readonly includeInstance?: boolean
}

export interface ProblemInit {
  /** RFC 9457 `type` URI. Defaults to `"about:blank"`. */
  readonly type?: string
  /** Short human-readable summary. Defaults to the HTTP reason phrase for `status`. */
  readonly title?: string
  /** Occurrence-specific explanation. */
  readonly detail?: string
  /** Occurrence URI (e.g. request pathname or trace URI). */
  readonly instance?: string
  /** Optional machine code extension. */
  readonly code?: string
  /** Optional agent/developer fix hint extension. */
  readonly fix?: string
  /** Additional RFC 9457 extension members. */
  readonly extensions?: Readonly<Record<string, unknown>>
  /** Additional HTTP response headers. */
  readonly headers?: HeadersInit
}

function resolveTypeUri(code: string | undefined, typeBase: string | undefined): string {
  if (!typeBase || !code) return "about:blank"
  return `${typeBase.replace(/\/+$/, "")}/${encodeURIComponent(code)}`
}

/**
 * Build an `ErrorFormatter` that serializes every Hyper error (thrown `HyperError`,
 * validation errors, 404, 405, body limits, method overrides, and 500s) as an
 * RFC 9457 `application/problem+json` response.
 */
export function problemJson(options: ProblemJsonOptions = {}): ErrorFormatter {
  const typeBase = options.typeBase
  const includeInstance = options.includeInstance !== false

  return (err: HyperError, req?: Request): Response => {
    const body: Record<string, unknown> = {
      type: resolveTypeUri(err.code, typeBase),
      title: err.message || STATUS_TITLES[err.status] || "Error",
      status: err.status,
    }
    if (err.why !== undefined) body.detail = err.why
    if (includeInstance && req !== undefined) {
      const rawUrl = req.url
      body.instance = extractPathname(rawUrl, rawUrl.indexOf("?"))
    }
    if (err.code !== undefined) body.code = err.code
    if (err.fix !== undefined) body.fix = err.fix
    if (err.links !== undefined) body.links = err.links
    if (err.details !== undefined) body.details = err.details

    return new Response(JSON.stringify(body), {
      status: err.status,
      headers: PROBLEM_HEADERS,
    })
  }
}

/**
 * Return-value helper for sending an RFC 9457 `application/problem+json`
 * response directly from a route handler.
 */
export function problem(status: number, init: ProblemInit = {}): Response {
  const body: Record<string, unknown> = {
    ...(init.extensions ?? {}),
    type: init.type ?? "about:blank",
    title: init.title ?? STATUS_TITLES[status] ?? "Error",
    status,
  }
  if (init.detail !== undefined) body.detail = init.detail
  if (init.instance !== undefined) body.instance = init.instance
  if (init.code !== undefined) body.code = init.code
  if (init.fix !== undefined) body.fix = init.fix

  if (!init.headers) {
    return new Response(JSON.stringify(body), { status, headers: PROBLEM_HEADERS })
  }
  const headers = new Headers(PROBLEM_HEADERS)
  new Headers(init.headers).forEach((v, k) => headers.set(k, v))
  headers.set("content-type", PROBLEM_CONTENT_TYPE)
  return new Response(JSON.stringify(body), { status, headers })
}
