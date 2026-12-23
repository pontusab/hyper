/**
 * Zero-allocation URL, pathname, and query-string helpers for the HTTP hot path.
 */

import { isForbiddenJsonKey } from "./security.ts"

export function isHttpsUrl(u: string): boolean {
  return u.length > 5 && u.charCodeAt(4) === 115 /* 's' */ && u.startsWith("https:")
}

export function extractPathname(url: string, qIdx: number): string {
  // Fast-path standard http:// (colon at 4) and https:// (colon at 5) without scanning.
  let afterScheme: number
  if (url.charCodeAt(4) === 58 /* ':' */) {
    afterScheme = 7
  } else if (url.charCodeAt(5) === 58 /* ':' */) {
    afterScheme = 8
  } else {
    const schemeEnd = url.indexOf("://")
    if (schemeEnd < 0) return "/"
    afterScheme = schemeEnd + 3
  }
  const pathStart = url.indexOf("/", afterScheme)
  if (pathStart < 0) return "/"
  const hIdx = url.indexOf("#", pathStart)
  const end = qIdx < 0 ? hIdx : hIdx < 0 ? qIdx : qIdx < hIdx ? qIdx : hIdx
  return end < 0 ? url.slice(pathStart) : url.slice(pathStart, end)
}

/**
 * The path a request is routed by, without query or fragment. Plugins that match
 * paths should use this so they always agree with the router.
 */
export function requestPathname(req: Request): string {
  const url = req.url
  return extractPathname(url, url.indexOf("?"))
}

/**
 * Single-pass ASCII query string parser (no intermediate query substring slice,
 * no extra indexOf scans). Automatically falls back to URLSearchParams when
 * `%` or `+` encoding is encountered.
 *
 * A key that's repeated becomes a list: `?tag=a&tag=b` is `{ tag: ["a", "b"] }`.
 */
export function parseQueryFromRawUrl(
  rawUrl: string,
  knownQStart?: number,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {}
  const qStart = knownQStart !== undefined ? knownQStart : rawUrl.indexOf("?")
  if (qStart < 0) return out
  const len = rawUrl.length
  let i = qStart + 1
  if (i >= len) return out

  let keyStart = i
  let eqPos = -1
  for (; i < len; i++) {
    const c = rawUrl.charCodeAt(i)
    if (c === 38 /* & */) {
      if (eqPos >= 0) {
        addQueryValue(out, rawUrl.slice(keyStart, eqPos), rawUrl.slice(eqPos + 1, i))
      } else if (i > keyStart) {
        addQueryValue(out, rawUrl.slice(keyStart, i), "")
      }
      keyStart = i + 1
      eqPos = -1
    } else if (c === 61 /* = */ && eqPos < 0) {
      eqPos = i
    } else if (c === 37 /* % */ || c === 43 /* + */) {
      const hash = rawUrl.indexOf("#", qStart)
      const sp = new URLSearchParams(rawUrl.slice(qStart + 1, hash < 0 ? len : hash))
      const decoded: Record<string, string | string[]> = {}
      sp.forEach((v, k) => {
        addQueryValue(decoded, k, v)
      })
      return decoded
    } else if (c === 35 /* # */) {
      break
    }
  }
  if (eqPos >= 0) {
    addQueryValue(out, rawUrl.slice(keyStart, eqPos), rawUrl.slice(eqPos + 1, i))
  } else if (i > keyStart) {
    addQueryValue(out, rawUrl.slice(keyStart, i), "")
  }
  return out
}

function addQueryValue(out: Record<string, string | string[]>, key: string, value: string): void {
  if ((key.length === 9 || key.length === 11) && isForbiddenJsonKey(key)) return
  const existing = out[key]
  // Own keys only, or `?toString=a` would find `Object.prototype.toString`.
  if (existing === undefined || !Object.hasOwn(out, key)) {
    out[key] = value
    return
  }
  if (typeof existing === "string") out[key] = [existing, value]
  else existing.push(value)
}

export function urlHasQueryKey(url: string, qStart: number, key: string): boolean {
  // Fast native SIMD substring pre-check: skips loop & `#` scan for >99.9% of URLs.
  if (url.indexOf(key, qStart + 1) < 0) return false
  const hash = url.indexOf("#", qStart)
  const qEnd = hash < 0 ? url.length : hash
  const keyLen = key.length
  let i = qStart + 1
  while (i < qEnd) {
    const delim = url.indexOf("&", i)
    const segEnd = delim < 0 || delim >= qEnd ? qEnd : delim
    if (
      i + keyLen <= segEnd &&
      url.startsWith(key, i) &&
      (i + keyLen === segEnd || url.charCodeAt(i + keyLen) === 61) /* '=' */
    ) {
      return true
    }
    if (delim < 0) return false
    i = delim + 1
  }
  return false
}
