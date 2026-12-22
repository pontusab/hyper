/**
 * Redaction — path-based masking for log events.
 *
 * Performance note: we pre-compile the redact path list into a small set
 * and short-circuit when the set is empty.
 */

const MASK = "[REDACTED]"

/** Default keys that are always masked when encountered. */
export const DEFAULT_REDACT: readonly string[] = [
  "password",
  "pass",
  "token",
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "secret",
  "api_key",
  "apiKey",
  "access_token",
  "refresh_token",
  "ssn",
] as const

export function compileRedactSet(paths: readonly string[]): ReadonlySet<string> {
  const set = new Set<string>()
  for (let i = 0; i < paths.length; i++) {
    set.add(paths[i]!.toLowerCase())
  }
  return set
}

const DEFAULT_REDACT_SET: ReadonlySet<string> = compileRedactSet(DEFAULT_REDACT)

export function redactWithSet(value: unknown, set: ReadonlySet<string>): unknown {
  if (value == null || set.size === 0) return value
  return walk(value, set, "")
}

export function redact(value: unknown, paths: readonly string[] = DEFAULT_REDACT): unknown {
  if (value == null) return value
  const set = paths === DEFAULT_REDACT ? DEFAULT_REDACT_SET : compileRedactSet(paths)
  if (set.size === 0) return value
  return walk(value, set, "")
}

function walk(v: unknown, set: ReadonlySet<string>, prefix: string): unknown {
  if (v == null || typeof v !== "object") return v
  if (Array.isArray(v)) {
    const len = v.length
    const arr = new Array<unknown>(len)
    for (let i = 0; i < len; i++) {
      arr[i] = walk(v[i], set, `${prefix}[${i}]`)
    }
    return arr
  }
  const src = v as Record<string, unknown>
  const out: Record<string, unknown> = {}
  const hasPrefix = prefix.length > 0
  for (const k in src) {
    if (!Object.prototype.hasOwnProperty.call(src, k)) continue
    const kLower = k.toLowerCase()
    if (set.has(kLower)) {
      out[k] = MASK
      continue
    }
    if (hasPrefix) {
      const path = `${prefix}.${k}`
      if (set.has(path.toLowerCase())) {
        out[k] = MASK
      } else {
        const val = src[k]
        out[k] = val !== null && typeof val === "object" ? walk(val, set, path) : val
      }
    } else {
      const val = src[k]
      out[k] = val !== null && typeof val === "object" ? walk(val, set, k) : val
    }
  }
  return out
}
