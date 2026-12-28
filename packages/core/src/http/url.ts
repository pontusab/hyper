/**
 * Zero-allocation URL, pathname, and query-string helpers for the HTTP hot path.
 */

import { isForbiddenJsonKey } from "../security/defaults.ts"

export const isHttpsUrl = (u: string): boolean => u.charCodeAt(4) === 115 && u.startsWith("https:")

export function extractPathname(url: string, qIdx: number): string {
  // Fast-path standard http:// (colon at 4) and https:// (colon at 5).
  let after = url.charCodeAt(4) === 58 ? 7 : url.charCodeAt(5) === 58 ? 8 : -1
  if (after < 0) {
    const i = url.indexOf("://")
    if (i < 0) return "/"
    after = i + 3
  }
  const start = url.indexOf("/", after)
  if (start < 0) return "/"
  const hIdx = url.indexOf("#", start)
  const end = qIdx < 0 ? hIdx : hIdx < 0 || qIdx < hIdx ? qIdx : hIdx
  return end < 0 ? url.slice(start) : url.slice(start, end)
}

/** Pathname a request is routed by, without query or fragment. */
export function requestPathname(req: Request): string {
  return extractPathname(req.url, req.url.indexOf("?"))
}

/**
 * Single-pass ASCII query parser that falls back to `URLSearchParams` only when
 * `%` or `+` encoding appears. Repeated keys collect into arrays (`?tag=a&tag=b`).
 *
 * The common single-key assignment is inlined to avoid per-key call overhead in Bun's AOT compiler.
 */
export function parseQueryFromRawUrl(
  rawUrl: string,
  knownQStart?: number,
): Record<string, string | string[]> {
  const qStart = knownQStart ?? rawUrl.indexOf("?")
  const len = rawUrl.length
  if (qStart < 0 || qStart + 1 >= len) return {}

  const out: Record<string, string | string[]> = {}
  let keyStart = qStart + 1
  let eqPos = -1
  for (let i = keyStart; i <= len; i++) {
    const c = i < len ? rawUrl.charCodeAt(i) : 35
    if (c > 61) continue
    if (c === 61) {
      if (eqPos < 0) eqPos = i
    } else if (c === 38 || c === 35) {
      if (eqPos >= 0) {
        const key = rawUrl.slice(keyStart, eqPos)
        if (!isForbiddenJsonKey(key)) {
          const val = rawUrl.slice(eqPos + 1, i)
          const prev = out[key]
          if (prev === undefined) out[key] = val
          else appendQueryCollision(out, key, prev, val)
        }
      } else if (i > keyStart) {
        addQueryValue(out, rawUrl.slice(keyStart, i), "")
      }
      if (c === 35) break
      keyStart = i + 1
      eqPos = -1
    } else if (c === 37 || c === 43) {
      return decodeQueryFallback(rawUrl, qStart, len)
    }
  }
  return out
}

function addQueryValue(out: Record<string, string | string[]>, key: string, value: string): void {
  if (isForbiddenJsonKey(key)) return
  const prev = out[key]
  if (prev === undefined) out[key] = value
  else appendQueryCollision(out, key, prev, value)
}

function appendQueryCollision(
  out: Record<string, string | string[]>,
  key: string,
  prev: string | string[],
  value: string,
): void {
  if (!Object.hasOwn(out, key)) out[key] = value
  else if (typeof prev === "string") out[key] = [prev, value]
  else prev.push(value)
}

function decodeQueryFallback(
  rawUrl: string,
  qStart: number,
  len: number,
): Record<string, string | string[]> {
  const hash = rawUrl.indexOf("#", qStart)
  const decoded: Record<string, string | string[]> = {}
  for (const [k, v] of new URLSearchParams(rawUrl.slice(qStart + 1, hash < 0 ? len : hash))) {
    addQueryValue(decoded, k, v)
  }
  return decoded
}

export function urlHasQueryKey(url: string, qStart: number, key: string): boolean {
  let i = qStart + 1
  const hash = url.indexOf("#", i)
  const qEnd = hash < 0 ? url.length : hash
  const pct = url.indexOf("%", i)
  if (pct >= 0 && pct < qEnd) {
    return new URLSearchParams(url.slice(i, qEnd)).has(key)
  }
  while ((i = url.indexOf(key, i)) >= 0 && i < qEnd) {
    const after = i + key.length
    if (
      (i === qStart + 1 || url.charCodeAt(i - 1) === 38) &&
      (after === qEnd || url.charCodeAt(after) === 61 || url.charCodeAt(after) === 38)
    ) {
      return true
    }
    i = after
  }
  return false
}
