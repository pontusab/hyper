/**
 * Redaction — path-based masking for log events.
 *
 * Performance note: we pre-compile the redact path list into a small set
 * and short-circuit when the set is empty.
 */

const MASK = "[REDACTED]"
const MAX_DEPTH = 32
const MAX_DEPTH_MASK = "[MaxDepth]"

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
  "id_token",
  "client_secret",
  "private_key",
  "ssn",
] as const

/** Compare names without case, underscores, or hyphens so one entry covers every spelling. */
function normalizeRedactName(name: string): string {
  return name.toLowerCase().replace(/[_-]/g, "")
}

export function compileRedactSet(paths: readonly string[]): ReadonlySet<string> {
  const set = new Set<string>()
  for (let i = 0; i < paths.length; i++) {
    set.add(normalizeRedactName(paths[i]!))
  }
  return set
}

let defaultRedactSet: ReadonlySet<string> | null = null

export function getDefaultRedactSet(): ReadonlySet<string> {
  return (defaultRedactSet ??= compileRedactSet(DEFAULT_REDACT))
}

/** Assign `key` without invoking `Object.prototype.__proto__` setter. */
export function setSafeProp(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    })
  } else {
    target[key] = value
  }
}

export function redactWithSet(value: unknown, set: ReadonlySet<string>): unknown {
  return walk(value, set, "", new Set(), 0)
}

export function redact(value: unknown, paths: readonly string[] = DEFAULT_REDACT): unknown {
  const set = paths === DEFAULT_REDACT ? getDefaultRedactSet() : compileRedactSet(paths)
  return walk(value, set, "", new Set(), 0)
}

/** Copies a value into something `JSON.stringify` can write, masking as it goes. */
function walk(
  v: unknown,
  set: ReadonlySet<string>,
  prefix: string,
  parents: Set<object>,
  depth: number,
): unknown {
  if (typeof v === "bigint") return v.toString()
  if (v === null || typeof v !== "object") return v
  if (depth > MAX_DEPTH) return MAX_DEPTH_MASK
  if (parents.has(v)) return "[Circular]"
  parents.add(v)
  try {
    return walkObject(v, set, prefix, parents, depth)
  } finally {
    parents.delete(v)
  }
}

function walkPlainObject(
  src: Record<string, unknown>,
  set: ReadonlySet<string>,
  prefix: string,
  parents: Set<object>,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const hasPrefix = prefix.length > 0
  for (const k in src) {
    if (!Object.hasOwn(src, k)) continue
    const path = hasPrefix ? `${prefix}.${k}` : k
    if (set.has(normalizeRedactName(k)) || (hasPrefix && set.has(normalizeRedactName(path)))) {
      setSafeProp(out, k, MASK)
    } else {
      setSafeProp(out, k, walk(src[k], set, path, parents, depth + 1))
    }
  }
  return out
}

function walkObject(
  v: object,
  set: ReadonlySet<string>,
  prefix: string,
  parents: Set<object>,
  depth: number,
): unknown {
  if (Array.isArray(v)) {
    const len = v.length
    const arr = new Array<unknown>(len)
    for (let i = 0; i < len; i++) {
      arr[i] = walk(v[i], set, `${prefix}[${i}]`, parents, depth + 1)
    }
    return arr
  }
  if (ArrayBuffer.isView(v)) return `[${v.byteLength} bytes]`
  if (v instanceof Map) {
    const out: Record<string, unknown> = {}
    const hasPrefix = prefix.length > 0
    for (const [mk, mv] of v) {
      const k = String(mk)
      const path = hasPrefix ? `${prefix}.${k}` : k
      if (set.has(normalizeRedactName(k)) || (hasPrefix && set.has(normalizeRedactName(path)))) {
        setSafeProp(out, k, MASK)
      } else {
        setSafeProp(out, k, walk(mv, set, path, parents, depth + 1))
      }
    }
    return out
  }
  if (v instanceof Set) {
    const arr: unknown[] = []
    let i = 0
    for (const item of v) {
      arr.push(walk(item, set, `${prefix}[${i++}]`, parents, depth + 1))
    }
    return arr
  }
  if (v instanceof Error) {
    const { name, message, stack, cause } = v
    const fields: Record<string, unknown> = {}
    const own = v as unknown as Record<string, unknown>
    for (const k in own) {
      if (Object.hasOwn(own, k)) setSafeProp(fields, k, own[k])
    }
    fields.name = name
    fields.message = message
    fields.stack = stack
    if (cause !== undefined) fields.cause = cause
    return walkPlainObject(fields, set, prefix, parents, depth)
  }
  // Dates, URLs, and classes that say how they want to be written.
  const { toJSON } = v as { toJSON?: unknown }
  if (typeof toJSON === "function") return walk(toJSON.call(v), set, prefix, parents, depth + 1)

  return walkPlainObject(v as Record<string, unknown>, set, prefix, parents, depth)
}
