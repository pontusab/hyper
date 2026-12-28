/**
 * Handler source-signal analyzer for `@hyper/core/inspect`.
 *
 * Inspects route handler function text (`Function.prototype.toString`) to detect
 * sync-vs-async overhead, constant-literal static candidates, unused `query`
 * destructuring, and reachable pure-shape fast-path upgrades.
 */

import {
  HANDLER_FULL,
  HANDLER_QUERY,
  HANDLER_ZERO_ARG,
  type HandlerShapeMask,
} from "../runtime/handler-shape.ts"
import type { RouteHandler } from "../types.ts"
import type { RouteHandlerSignals } from "./inspect.ts"

const PURE_KEYS = new Set(["params", "query", "body"])
const NON_PURE_CTX_KEYS = new Set([
  "req",
  "url",
  "headers",
  "cookies",
  "responseHeaders",
  "ctx",
  "defer",
])

/** Strip comments and string/template contents while preserving token boundaries. */
function stripCommentsAndStrings(src: string): string {
  let out = ""
  let i = 0
  const len = src.length
  while (i < len) {
    const ch = src[i]!
    const next = src[i + 1]
    if (ch === "/" && next === "/") {
      i += 2
      while (i < len && src[i] !== "\n") i++
      continue
    }
    if (ch === "/" && next === "*") {
      i += 2
      while (i < len && !(src[i] === "*" && src[i + 1] === "/")) i++
      i += 2
      out += " "
      continue
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch
      out += quote
      i++
      while (i < len && src[i] !== quote) {
        if (src[i] === "\\") i += 2
        else i++
      }
      if (i < len) {
        out += quote
        i++
      }
      continue
    }
    out += ch
    i++
  }
  return out
}

function extractHandlerBody(src: string): string {
  const arrow = src.indexOf("=>")
  if (arrow !== -1) return src.slice(arrow + 2).trim()
  const brace = src.indexOf("{")
  return brace !== -1 ? src.slice(brace).trim() : ""
}

/**
 * Strictly conservative check that a JS object/array literal contains ONLY primitive literals
 * (no function calls, no variable references, no template interpolations).
 */
function isPureJsonLiteral(src: string): boolean {
  const trimmed = src.trim()
  if (
    !(trimmed.startsWith("{") && trimmed.endsWith("}")) &&
    !(trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return false
  }
  if (trimmed.includes("${") || trimmed.includes("...") || trimmed.includes("=>")) return false
  const noStrings = trimmed.replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`$\\])*`/g, '""')
  if (noStrings.includes("`")) return false
  const noKeys = noStrings.replace(/(?<=[{,\s])[$A-Z_a-z][$0-9A-Z_a-z]*\s*:/g, '"":')
  const idents = noKeys.match(/\b[$A-Z_a-z][$0-9A-Z_a-z]*\b/g) ?? []
  for (const id of idents) {
    if (id !== "true" && id !== "false" && id !== "null") return false
  }
  if (/[()=]/.test(noKeys)) return false
  return true
}

function isConstantLiteralExpression(expr: string): "string" | "json" | null {
  let s = expr.trim()
  if (s.startsWith("{") && s.endsWith("}")) {
    const inner = s.slice(1, -1).trim()
    if (!inner.startsWith("return")) return null
    s = inner.slice(6).trim().replace(/;$/, "").trim()
  }
  while (s.startsWith("(") && s.endsWith(")")) {
    s = s.slice(1, -1).trim()
  }
  if (/^(?:'[^'\\]*'|"[^"\\]*"|`[^`$\\]*`)$/.test(s)) return "string"

  const okMatch = /^(?:ok|text)\s*\(([\s\S]+)\)$/.exec(s)
  if (okMatch) {
    const arg = okMatch[1]!.trim()
    if (/^(?:'[^'\\]*'|"[^"\\]*"|`[^`$\\]*`)$/.test(arg)) {
      return s.startsWith("text") ? "string" : "json"
    }
    if (isPureJsonLiteral(arg)) return "json"
    return null
  }
  if (isPureJsonLiteral(s)) return "json"
  return null
}

function extractTopLevelDestructuredKeys(raw: string): string[] | null {
  const keys: string[] = []
  let depth = 0
  let token = ""
  for (let i = 0; i <= raw.length; i++) {
    const ch = raw[i]
    if (ch === "{" || ch === "[" || ch === "(") {
      depth++
      token += ch
      continue
    }
    if (ch === "}" || ch === "]" || ch === ")") {
      depth--
      if (depth < 0) return null
      token += ch
      continue
    }
    if (depth === 0 && (ch === "," || i === raw.length)) {
      const part = token.trim()
      token = ""
      if (part.length === 0) continue
      if (part.startsWith("...")) return null
      const keyMatch = /^([$A-Z_a-z][$0-9A-Z_a-z]*)/.exec(part)
      if (!keyMatch) return null
      const key = keyMatch[1]!
      if (!PURE_KEYS.has(key)) return null
      keys.push(key)
      continue
    }
    token += ch ?? ""
  }
  return depth === 0 ? keys : null
}

/** Extract static performance signals from a single route handler function. */
export function analyzeHandlerSignals(
  fn: RouteHandler,
  shape: HandlerShapeMask,
  hasMiddleware: boolean,
  isBodyPostPath: boolean,
): RouteHandlerSignals {
  const rawSrc = Function.prototype.toString.call(fn).trimStart()
  const isAsync = fn.constructor?.name === "AsyncFunction" || /^async\b/.test(rawSrc)

  // Wrapped middleware chains compile to synthetic closures (`(ictx) => ...`) — don't misattribute them.
  if (hasMiddleware) {
    return {
      isAsync,
      hasAwait: true,
      canBecomePureShape: false,
      hasUnusedQuery: false,
      returnsConstantLiteral: false,
    }
  }

  const bodyRaw = extractHandlerBody(rawSrc)
  const bodyClean = stripCommentsAndStrings(bodyRaw)
  const hasAwait = /\bawait\b/.test(bodyClean)

  // Check unused `query` in pure destructured handler: `({ params, query }) => ...`
  let hasUnusedQuery = false
  if (shape >= 0 && (shape & HANDLER_QUERY) !== 0) {
    const paramHeader = rawSrc.slice(0, rawSrc.indexOf("=>"))
    const qMatch = /\bquery(?:\s*:\s*([$A-Z_a-z][$0-9A-Z_a-z]*))?/.exec(paramHeader)
    const boundName = qMatch?.[1] ?? "query"
    const usageRe = new RegExp(`\\b${boundName}\\b`)
    if (!usageRe.test(bodyClean)) hasUnusedQuery = true
  }

  // Constant literal candidate for zero-arg sync handlers
  let returnsConstantLiteral = false
  let constantLiteralKind: "string" | "json" | undefined
  if (shape === HANDLER_ZERO_ARG && !isAsync) {
    const lit = isConstantLiteralExpression(bodyRaw)
    if (lit !== null) {
      returnsConstantLiteral = true
      constantLiteralKind = lit
    }
  }

  // Reachable pure-shape analysis when `classifyHandler(fn)` returned HANDLER_FULL (-1)
  let canBecomePureShape = false
  let pureReason: RouteHandlerSignals["pureReason"]
  let suggestedPureParams: string | undefined

  if (shape === HANDLER_FULL) {
    const allowedKeys = isBodyPostPath ? new Set(["params", "body"]) : new Set(["params", "query"])

    // Case 1: Identifier parameter `(c) => c.params.id` or `c => c.body`
    const identMatch =
      /^(?:async\s*)?(?:\(\s*([$A-Z_a-z][$0-9A-Z_a-z]*)\s*\)|([$A-Z_a-z][$0-9A-Z_a-z]*))\s*=>/.exec(
        rawSrc,
      )
    if (identMatch) {
      const paramName = identMatch[1] ?? identMatch[2]!
      const propRe = new RegExp(`\\b${paramName}\\.([$A-Z_a-z][$0-9A-Z_a-z]*)\\b`, "g")
      const accessed = new Set<string>()
      let usesNonPure = false
      for (const m of bodyClean.matchAll(propRe)) {
        const key = m[1]!
        if (NON_PURE_CTX_KEYS.has(key) || !allowedKeys.has(key)) {
          usesNonPure = true
          break
        }
        accessed.add(key)
      }
      const strippedMemberAccess = bodyClean.replace(
        new RegExp(`\\b${paramName}\\.[$A-Z_a-z][$0-9A-Z_a-z]*\\b`, "g"),
        "",
      )
      const passedWhole = new RegExp(`\\b${paramName}\\b`).test(strippedMemberAccess)

      if (!usesNonPure && !passedWhole && accessed.size > 0) {
        canBecomePureShape = true
        pureReason = "identifier-param"
        suggestedPureParams = `{ ${[...accessed].join(", ")} }`
      }
    }

    // Case 2: Nested destructuring `({ params: { id } }) => ...` or defaults `({ query = {} }) => ...`
    if (!canBecomePureShape) {
      const nestedDestructure = /^(?:async\s*)?\(\s*\{([\s\S]+?)\}\s*\)\s*=>/.exec(rawSrc)
      if (nestedDestructure) {
        const inside = nestedDestructure[1]!
        const topKeys = extractTopLevelDestructuredKeys(inside)
        if (topKeys !== null && topKeys.length > 0 && topKeys.every((k) => allowedKeys.has(k))) {
          canBecomePureShape = true
          pureReason =
            inside.includes("{") || inside.includes("[") ? "nested-destructure" : "default-or-rest"
          suggestedPureParams = `{ ${topKeys.join(", ")} }`
        }
      }
    }

    // Case 3: Regular `function({ params }) { ... }` expression
    if (!canBecomePureShape) {
      const fnExpr = /^(?:async\s*)?function\b[^(]*\(\s*\{([^}]+)\}\s*\)/.exec(rawSrc)
      if (fnExpr) {
        const topKeys = extractTopLevelDestructuredKeys(fnExpr[1]!)
        if (
          topKeys !== null &&
          topKeys.length > 0 &&
          topKeys.every((k) => allowedKeys.has(k)) &&
          !/\barguments\b|\bthis\b/.test(bodyClean)
        ) {
          canBecomePureShape = true
          pureReason = "function-expr"
          suggestedPureParams = `{ ${topKeys.join(", ")} }`
        }
      }
    }
  }

  return {
    isAsync,
    hasAwait: !isAsync || hasAwait || bodyClean.includes("Promise") || bodyClean.includes(".then("),
    canBecomePureShape,
    ...(pureReason !== undefined && { pureReason }),
    ...(suggestedPureParams !== undefined && { suggestedPureParams }),
    hasUnusedQuery,
    returnsConstantLiteral,
    ...(constantLiteralKind !== undefined && { constantLiteralKind }),
  }
}
