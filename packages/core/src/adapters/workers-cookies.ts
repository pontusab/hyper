/**
 * `Bun.CookieMap` for runtimes without Bun.
 *
 * `workers-cookies.test.ts` runs both through the same cases, so they can't drift apart.
 */

import type { CookieInit, CookieMap, CookieStoreDeleteOptions } from "bun"

const SAME_SITE: Readonly<Record<string, string>> = { strict: "Strict", lax: "Lax", none: "None" }
const TOKEN = /^[!#$%&'*+\-.^_`|~\w]+$/

interface Change {
  /** `null` when the cookie was deleted. */
  readonly value: string | null
  readonly header: string
}

export class PortableCookieMap implements CookieMap {
  readonly #received: (readonly [string, string])[] = []
  readonly #changes = new Map<string, Change>()

  constructor(header: string) {
    for (const part of header.split(";")) {
      const eq = part.indexOf("=")
      if (eq === -1) continue
      const name = part.slice(0, eq).trim()
      if (name !== "") this.#received.push([name, decode(part.slice(eq + 1).trim())])
    }
  }

  get size(): number {
    return this.#list().length
  }

  get(name: string): string | null {
    const change = this.#changes.get(name)
    if (change !== undefined) return change.value
    return this.#received.find(([n]) => n === name)?.[1] ?? null
  }

  has(name: string): boolean {
    return this.get(name) !== null
  }

  set(name: string, value: string, options?: CookieInit): void
  set(options: CookieInit): void
  set(nameOrInit: string | CookieInit, value = "", options?: CookieInit): void {
    const init =
      typeof nameOrInit === "string" ? { ...options, name: nameOrInit, value } : nameOrInit
    const name = init.name ?? ""
    const text = String(init.value ?? "")
    this.#change(name, text, serialize(name, text, init))
  }

  delete(name: string, options?: Omit<CookieStoreDeleteOptions, "name">): void
  delete(options: CookieStoreDeleteOptions): void
  delete(
    nameOrInit: string | CookieStoreDeleteOptions,
    options?: Omit<CookieStoreDeleteOptions, "name">,
  ): void {
    const init = typeof nameOrInit === "string" ? { ...options, name: nameOrInit } : nameOrInit
    const header = serialize(init.name, "", {
      ...(init.path !== undefined && { path: init.path }),
      ...(init.domain && { domain: init.domain }),
      expires: new Date(0),
    })
    this.#change(init.name, null, header)
  }

  toSetCookieHeaders(): string[] {
    return Array.from(this.#changes.values(), (change) => change.header)
  }

  toJSON(): Record<string, string> {
    const out: Record<string, string> = {}
    for (const [name, value] of this.#list()) {
      // The first cookie of a name wins, as in `get()`. Safe for `__proto__`.
      if (!Object.hasOwn(out, name)) Object.defineProperty(out, name, { value, enumerable: true })
    }
    return out
  }

  entries(): ReturnType<CookieMap["entries"]> {
    return this.#list().values()
  }

  *keys(): IterableIterator<string> {
    for (const [name] of this.#list()) yield name
  }

  *values(): IterableIterator<string> {
    for (const [, value] of this.#list()) yield value
  }

  forEach(callback: (value: string, key: string, map: CookieMap) => void): void {
    for (const [name, value] of this.#list()) callback(value, name, this)
  }

  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.entries()
  }

  #change(name: string, value: string | null, header: string): void {
    this.#changes.set(name, { value, header })
  }

  /** Changed cookies first, then the received ones that weren't changed. */
  #list(): [string, string][] {
    const list: [string, string][] = []
    for (const [name, { value }] of this.#changes) if (value !== null) list.push([name, value])
    for (const [name, value] of this.#received) {
      if (!this.#changes.has(name)) list.push([name, value])
    }
    return list
  }
}

function decode(value: string): string {
  if (!value.includes("%")) return value
  try {
    return decodeURIComponent(value)
  } catch {
    // Bun keeps the valid parts of a badly encoded value.
    const bytes = value.replace(/%([0-9a-f]{2})/gi, (_, hex) =>
      String.fromCharCode(Number.parseInt(hex, 16)),
    )
    return new TextDecoder().decode(Uint8Array.from(bytes, (c) => c.charCodeAt(0)))
  }
}

function serialize(name: string, value: string, init: CookieInit): string {
  if (!TOKEN.test(name)) throw invalid("name")
  const { domain, path = "/", sameSite = "lax" } = init
  if (domain && !isAttributeValue(domain)) throw invalid("domain")
  if (!isAttributeValue(path)) throw invalid("path")
  const site = Object.hasOwn(SAME_SITE, sameSite) ? SAME_SITE[sameSite] : undefined
  if (site === undefined) {
    throw new TypeError("Invalid sameSite value. Must be 'strict', 'lax', or 'none'")
  }
  let out = `${name}=${encodeURIComponent(value)}`
  if (domain) out += `; Domain=${domain}`
  if (path) out += `; Path=${path}`
  if (init.expires !== undefined) out += `; Expires=${toDate(init.expires).toUTCString()}`
  if (init.maxAge !== undefined) out += `; Max-Age=${init.maxAge}`
  if (init.secure) out += "; Secure"
  if (init.httpOnly) out += "; HttpOnly"
  if (init.partitioned) out += "; Partitioned"
  return `${out}; SameSite=${site}`
}

/** A number is seconds since 1970, as in `Bun.CookieMap`. */
function toDate(expires: number | Date | string): Date {
  const date = new Date(typeof expires === "number" ? expires * 1000 : expires)
  if (Number.isNaN(date.getTime())) throw new TypeError("Invalid cookie expiration date")
  return date
}

/** Printable ASCII without `;`, so a value can't add attributes or headers. */
function isAttributeValue(value: string): boolean {
  return /^[\x20-\x3a\x3c-\x7e]*$/.test(value)
}

function invalid(field: string): TypeError {
  return new TypeError(`Invalid cookie ${field}: contains invalid characters`)
}
