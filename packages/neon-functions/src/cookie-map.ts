/**
 * `Bun.CookieMap` for Node: parsed request cookies plus `Set-Cookie` headers for changed ones.
 */

type SameSite = "strict" | "lax" | "none"

interface CookieInit {
  name?: string
  value?: string
  domain?: string | null
  path?: string
  expires?: number | Date | string
  maxAge?: number
  secure?: boolean
  httpOnly?: boolean
  sameSite?: SameSite
  partitioned?: boolean
}

const COOKIE_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const ATTRIBUTE_UNSAFE = /[;\r\n\0]/
const SAME_SITE: Record<SameSite, string> = { strict: "Strict", lax: "Lax", none: "None" }

function decodeCookie(value: string): string {
  try {
    return decodeURIComponent(value)
  } catch {
    return value
  }
}

function serializeCookie(name: string, value: string, o: CookieInit): string {
  if (!COOKIE_NAME.test(name)) throw new TypeError("Invalid cookie name")
  const path = o.path ?? "/"
  if (ATTRIBUTE_UNSAFE.test(path) || ATTRIBUTE_UNSAFE.test(o.domain ?? "")) {
    throw new TypeError("Invalid cookie attribute: contains invalid characters")
  }
  let out = `${name}=${encodeURIComponent(value)}`
  if (o.domain) out += `; Domain=${o.domain}`
  if (path) out += `; Path=${path}`
  if (o.expires !== undefined) {
    // Bun reads numbers as seconds since the epoch.
    const at = typeof o.expires === "number" ? new Date(o.expires * 1000) : new Date(o.expires)
    if (Number.isNaN(at.getTime())) throw new TypeError("Invalid cookie expiration date")
    out += `; Expires=${at.toUTCString()}`
  }
  if (o.maxAge !== undefined) out += `; Max-Age=${o.maxAge}`
  if (o.secure) out += "; Secure"
  if (o.httpOnly) out += "; HttpOnly"
  if (o.partitioned) out += "; Partitioned"
  return `${out}; SameSite=${SAME_SITE[o.sameSite ?? "lax"]}`
}

export class CookieMap {
  readonly #values = new Map<string, string>()
  readonly #changes = new Map<string, string>()

  constructor(init: string | Record<string, string> | Iterable<readonly [string, string]> = "") {
    if (typeof init !== "string") {
      const entries = Symbol.iterator in init ? init : Object.entries(init)
      for (const [name, value] of entries as Iterable<readonly [string, string]>) {
        this.#values.set(name, value)
      }
      return
    }
    for (const pair of init.split(";")) {
      const eq = pair.indexOf("=")
      if (eq === -1) continue
      const name = pair.slice(0, eq).trim()
      // First one wins, as in Bun: a duplicate added later must not replace a session cookie.
      if (name && !this.#values.has(name)) {
        this.#values.set(name, decodeCookie(pair.slice(eq + 1).trim()))
      }
    }
  }

  get size(): number {
    return this.#values.size
  }
  get(name: string): string | null {
    return this.#values.get(name) ?? null
  }
  has(name: string): boolean {
    return this.#values.has(name)
  }
  set(nameOrInit: string | CookieInit, value?: string, options: CookieInit = {}): void {
    const init = typeof nameOrInit === "string" ? options : nameOrInit
    const name = typeof nameOrInit === "string" ? nameOrInit : (nameOrInit.name ?? "")
    const val = String((typeof nameOrInit === "string" ? value : nameOrInit.value) ?? "")
    const header = serializeCookie(name, val, init)
    this.#values.set(name, val)
    this.#changes.delete(name)
    this.#changes.set(name, header)
  }
  delete(nameOrInit: string | CookieInit, options: CookieInit = {}): void {
    const init = typeof nameOrInit === "string" ? options : nameOrInit
    const name = typeof nameOrInit === "string" ? nameOrInit : (nameOrInit.name ?? "")
    const header = serializeCookie(name, "", { ...init, expires: 0 })
    this.#values.delete(name)
    this.#changes.delete(name)
    this.#changes.set(name, header)
  }
  toSetCookieHeaders(): string[] {
    return [...this.#changes.values()]
  }
  toJSON(): Record<string, string> {
    return Object.fromEntries(this.#values)
  }
  forEach(fn: (value: string, key: string, map: CookieMap) => void): void {
    for (const [k, v] of this.#values) fn(v, k, this)
  }
  entries(): MapIterator<[string, string]> {
    return this.#values.entries()
  }
  keys(): MapIterator<string> {
    return this.#values.keys()
  }
  values(): MapIterator<string> {
    return this.#values.values()
  }
  [Symbol.iterator](): MapIterator<[string, string]> {
    return this.#values.entries()
  }
}
