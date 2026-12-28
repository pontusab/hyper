/**
 * RFC 9457 Problem Details (`application/problem+json`) response helpers and formatter.
 */

import { copyHeadersSafe } from "../http/response.ts"
import { extractPathname } from "../http/url.ts"
import type { HyperError } from "./error.ts"

/** Symbol attached to built-in `ErrorFormatter`s (such as `problemJson()`) for tooling introspection. */
export const ERROR_FORMAT_SYMBOL: unique symbol = Symbol.for("@hyper/core/error-format")

const PROBLEM_CONTENT_TYPE = "application/problem+json; charset=utf-8"

let cachedProblemHeaders: Headers | null = null

function getProblemHeaders(): Headers {
  return (cachedProblemHeaders ??= new Headers({
    "content-type": PROBLEM_CONTENT_TYPE,
  }))
}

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
 * Unknown thrown errors are converted to a generic 500 `HyperError` first.
 */
export type ErrorFormatter = (error: HyperError, req?: Request) => Response

export interface ProblemJsonOptions {
  /** Base URI prepended to `error.code` for RFC 9457 `type`. Default: `"about:blank"`. */
  readonly typeBase?: string
  /** Populate RFC 9457 `instance` with the request pathname (never query string). Default: `true`. */
  readonly includeInstance?: boolean
}

export interface ProblemInit {
  readonly type?: string
  readonly title?: string
  readonly detail?: string
  readonly instance?: string
  readonly code?: string
  readonly fix?: string
  readonly extensions?: Readonly<Record<string, unknown>>
  readonly headers?: HeadersInit
}

function resolveTypeUri(code: string | undefined, typeBase: string | undefined): string {
  if (!typeBase || !code) return "about:blank"
  return `${typeBase.replace(/\/+$/, "")}/${encodeURIComponent(code)}`
}

/** Build an `ErrorFormatter` serializing all Hyper errors as RFC 9457 `application/problem+json`. */
export function problemJson(options: ProblemJsonOptions = {}): ErrorFormatter {
  const { typeBase, includeInstance = true } = options

  const formatter: ErrorFormatter = (err: HyperError, req?: Request): Response => {
    const body: Record<string, unknown> = {
      type: resolveTypeUri(err.code, typeBase),
      title: err.message || STATUS_TITLES[err.status] || "Error",
      status: err.status,
    }
    if (err.why !== undefined) body.detail = err.why
    if (includeInstance && req !== undefined) {
      body.instance = extractPathname(req.url, req.url.indexOf("?"))
    }
    if (err.code !== undefined) body.code = err.code
    if (err.fix !== undefined) body.fix = err.fix
    if (err.links !== undefined) body.links = err.links
    if (err.details !== undefined) body.details = err.details

    return new Response(JSON.stringify(body), {
      status: err.status,
      headers: getProblemHeaders(),
    })
  }

  return Object.assign(formatter, {
    [ERROR_FORMAT_SYMBOL]: "application/problem+json" as const,
  })
}

/** Return-value helper for sending an RFC 9457 `application/problem+json` response from a handler. */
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
    return new Response(JSON.stringify(body), { status, headers: getProblemHeaders() })
  }
  const headers = new Headers(getProblemHeaders())
  copyHeadersSafe(new Headers(init.headers), headers)
  headers.set("content-type", PROBLEM_CONTENT_TYPE)
  return new Response(JSON.stringify(body), { status, headers })
}
