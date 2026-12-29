/**
 * Conservative boot-time classification of arrow handler parameter lists so native
 * Bun routes can skip `RequestContext` allocation when a handler only reads pure inputs.
 */

import type { RouteHandler } from "../types.ts"

/** Handler needs the full `RequestContext` (cannot skip allocation). */
export const HANDLER_FULL = -1
/** Handler takes no parameters (`() => ...`). */
export const HANDLER_ZERO_ARG = 0
/** Handler destructures `params` from its sole parameter. */
export const HANDLER_PARAMS = 1
/** Handler destructures `query` from its sole parameter. */
export const HANDLER_QUERY = 2
/** Handler destructures `body` from its sole parameter. */
export const HANDLER_BODY = 4
/** Handler destructures `req` from its sole parameter. */
export const HANDLER_REQ = 8

export type HandlerShapeMask = number

/** Pure-input argument shape passed directly to classified handlers without allocating `RequestContext`. */
export interface PureHandlerInput {
  params?: Record<string, string>
  query?: unknown
  body?: unknown
  req?: Request
}

const ZERO_ARG_RE = /^(?:async\s*)?\(\s*\)\s*=>/
const DESTRUCTURED_RE = /^(?:async\s*)?\(\s*\{([^{}()[\]='"`/\\]+)\}\s*\)\s*=>/
const PROP_BINDING_RE = /^(params|query|body|req)(?:\s*:\s*[$A-Z_a-z][$0-9A-Z_a-z]*)?$/

/**
 * Classify an arrow handler's parameter list into a bitmask of pure input keys
 * (`params`, `query`, `body`, `req`), `HANDLER_ZERO_ARG`, or `HANDLER_FULL`.
 *
 * Strictly conservative: rejects regular `function` expressions (which can inspect
 * `arguments`/`this`), bound functions, default values, rest patterns, nested destructuring,
 * computed keys, comments, empty `{}` destructuring, and any key outside `params|query|body|req`.
 */
export function classifyHandler(fn: RouteHandler): HandlerShapeMask {
  if (fn.prototype !== undefined || fn.length > 1) return HANDLER_FULL
  const src = Function.prototype.toString.call(fn).trimStart()
  if (fn.length === 0) return ZERO_ARG_RE.test(src) ? HANDLER_ZERO_ARG : HANDLER_FULL

  const match = DESTRUCTURED_RE.exec(src)
  if (match === null) return HANDLER_FULL

  const parts = match[1]!.split(",")
  let mask = 0
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!.trim()
    if (part.length === 0) {
      // Allow a single trailing comma (`{ params, }`), reject leading/double commas.
      if (i === parts.length - 1 && mask !== 0) break
      return HANDLER_FULL
    }
    const binding = PROP_BINDING_RE.exec(part)
    if (binding === null) return HANDLER_FULL
    const prop = binding[1]!
    mask |=
      prop === "params"
        ? HANDLER_PARAMS
        : prop === "query"
          ? HANDLER_QUERY
          : prop === "body"
            ? HANDLER_BODY
            : HANDLER_REQ
  }
  return mask === 0 ? HANDLER_FULL : mask
}
