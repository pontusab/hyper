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
  return walk(value, set, "", [])
}

export function redact(value: unknown, paths: readonly string[] = DEFAULT_REDACT): unknown {
  const set = paths === DEFAULT_REDACT ? DEFAULT_REDACT_SET : compileRedactSet(paths)
  return walk(value, set, "", [])
}

/** Copies a value into something `JSON.stringify` can write, masking as it goes. */
function walk(v: unknown, set: ReadonlySet<string>, prefix: string, parents: object[]): unknown {
  if (typeof v === "bigint") return v.toString()
  if (v === null || typeof v !== "object") return v
  if (parents.includes(v)) return "[Circular]"
  parents.push(v)
  const out = walkObject(v, set, prefix, parents)
  parents.pop()
  return out
}

function walkObject(
  v: object,
  set: ReadonlySet<string>,
  prefix: string,
  parents: object[],
): unknown {
  if (Array.isArray(v)) {
    const len = v.length
    const arr = new Array<unknown>(len)
    for (let i = 0; i < len; i++) {
      arr[i] = walk(v[i], set, `${prefix}[${i}]`, parents)
    }
    return arr
  }
  if (ArrayBuffer.isView(v)) return `[${v.byteLength} bytes]`
  if (v instanceof Map) return walkObject(Object.fromEntries(v), set, prefix, parents)
  if (v instanceof Set) return walkObject([...v], set, prefix, parents)
  if (v instanceof Error) {
    const { name, message, stack, cause } = v
    const fields = { ...v, name, message, stack, ...(cause !== undefined && { cause }) }
    return walkObject(fields, set, prefix, parents)
  }
  // Dates, URLs, and classes that say how they want to be written.
  const { toJSON } = v as { toJSON?: unknown }
  if (typeof toJSON === "function") return walk(toJSON.call(v), set, prefix, parents)

  const src = v as Record<string, unknown>
  const out: Record<string, unknown> = {}
  const hasPrefix = prefix.length > 0
  for (const k in src) {
    if (!Object.hasOwn(src, k)) continue
    const path = hasPrefix ? `${prefix}.${k}` : k
    if (set.has(k.toLowerCase()) || (hasPrefix && set.has(path.toLowerCase()))) out[k] = MASK
    else out[k] = walk(src[k], set, path, parents)
  }
  return out
}
