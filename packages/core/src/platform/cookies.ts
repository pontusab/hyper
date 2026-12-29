/**
 * Pure Web Standards RFC 6265 `CookieMapLike` implementation matching
 * `Bun.CookieMap` semantics (default `Path=/; SameSite=Lax`, multi-`Set-Cookie`,
 * and strict header-injection rejection) with zero Bun or Node dependencies.
 */

import type {
  CookieDeleteOptions,
  CookieInit,
  CookieMapLike,
  CookieSameSite,
  CookieSetOptions,
} from "./types.ts"

const EPOCH_GMT = "Thu, 01 Jan 1970 00:00:00 GMT"

// RFC 6265 cookie-name token: visible ASCII excluding separators and control chars.
const COOKIE_NAME_SEPARATORS = /* @__PURE__ */ new Set([
  40, 41, 60, 62, 64, 44, 59, 58, 92, 34, 47, 91, 93, 63, 61, 123, 125,
])

function isControlChar(c: number): boolean {
  return c <= 0x1f || c === 0x7f
}

function assertSafeName(name: string): void {
  if (name.length === 0) {
    throw new TypeError(`Invalid cookie name: ${JSON.stringify(name)}`)
  }
  for (let i = 0; i < name.length; i++) {
    const c = name.charCodeAt(i)
    if (c <= 0x20 || c >= 0x7f || COOKIE_NAME_SEPARATORS.has(c)) {
      throw new TypeError(`Invalid cookie name: ${JSON.stringify(name)}`)
    }
  }
}

function assertSafeValue(value: string): void {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    if (isControlChar(c) || c === 59) {
      throw new TypeError("Invalid cookie value: must not contain control characters or ';'")
    }
  }
}

function assertSafeAttr(label: string, value: string): void {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i)
    if (isControlChar(c) || c === 59) {
      throw new TypeError(`Invalid cookie ${label}: must not contain control characters or ';'`)
    }
  }
}

function formatSameSite(sameSite: CookieSameSite | undefined): string {
  switch (sameSite) {
    case "strict":
      return "Strict"
    case "none":
      return "None"
    default:
      return "Lax"
  }
}

function serializeSetCookie(name: string, value: string, opts?: CookieSetOptions): string {
  assertSafeName(name)
  assertSafeValue(value)

  let out = `${name}=${value}`

  if (opts?.domain !== undefined && opts.domain !== "") {
    assertSafeAttr("domain", opts.domain)
    out += `; Domain=${opts.domain}`
  }

  const path = opts?.path ?? "/"
  if (path !== "") {
    assertSafeAttr("path", path)
    out += `; Path=${path}`
  }

  if (opts?.maxAge !== undefined) {
    if (!Number.isFinite(opts.maxAge)) {
      throw new TypeError("Invalid cookie maxAge: must be a finite number")
    }
    out += `; Max-Age=${Math.trunc(opts.maxAge)}`
  }

  if (opts?.expires !== undefined) {
    const date =
      opts.expires instanceof Date
        ? opts.expires
        : typeof opts.expires === "number"
          ? new Date(opts.expires * 1000)
          : new Date(opts.expires)
    if (!Number.isNaN(date.getTime())) {
      out += `; Expires=${date.toUTCString()}`
    }
  }

  if (opts?.secure) out += "; Secure"
  if (opts?.httpOnly) out += "; HttpOnly"
  if (opts?.partitioned) out += "; Partitioned"
  out += `; SameSite=${formatSameSite(opts?.sameSite)}`

  return out
}

const isOws = (c: number): boolean => c === 0x20 || c === 0x09

function parseCookieHeader(header: string): Map<string, string> {
  const map = new Map<string, string>()
  if (header.length === 0) return map

  let start = 0
  const len = header.length
  while (start < len) {
    let end = header.indexOf(";", start)
    if (end === -1) end = len

    let segStart = start
    while (segStart < end && isOws(header.charCodeAt(segStart))) segStart++
    let segEnd = end
    while (segEnd > segStart && isOws(header.charCodeAt(segEnd - 1))) segEnd--

    if (segEnd > segStart) {
      const eq = header.indexOf("=", segStart)
      if (eq > segStart && eq < segEnd) {
        let nameEnd = eq
        while (nameEnd > segStart && isOws(header.charCodeAt(nameEnd - 1))) nameEnd--
        let valStart = eq + 1
        while (valStart < segEnd && isOws(header.charCodeAt(valStart))) valStart++

        const name = header.slice(segStart, nameEnd)
        if (name.length > 0 && !map.has(name)) {
          let val = header.slice(valStart, segEnd)
          if (
            val.length >= 2 &&
            val.charCodeAt(0) === 0x22 &&
            val.charCodeAt(val.length - 1) === 0x22
          ) {
            val = val.slice(1, -1)
          }
          map.set(name, val)
        }
      }
    }
    start = end + 1
  }

  return map
}

export class WebCookieMap implements CookieMapLike {
  readonly #cookies: Map<string, string>
  #pending: Map<string, string> | null = null

  constructor(cookieHeader = "") {
    this.#cookies = parseCookieHeader(cookieHeader)
  }

  get size(): number {
    return this.#cookies.size
  }

  get(name: string): string | null {
    return this.#cookies.get(name) ?? null
  }

  has(name: string): boolean {
    return this.#cookies.has(name)
  }

  set(name: string, value: string, options?: CookieSetOptions): void
  set(options: CookieInit): void
  set(nameOrInit: string | CookieInit, value?: string, options?: CookieSetOptions): void {
    const name = typeof nameOrInit === "string" ? nameOrInit : nameOrInit.name
    const val = typeof nameOrInit === "string" ? (value ?? "") : nameOrInit.value
    const opts = typeof nameOrInit === "string" ? options : nameOrInit
    const serialized = serializeSetCookie(name, val, opts)
    this.#cookies.set(name, val)
    ;(this.#pending ??= new Map()).set(name, serialized)
  }

  delete(name: string, options?: CookieDeleteOptions): void
  delete(options: CookieDeleteOptions & { readonly name: string }): void
  delete(
    nameOrOpts: string | (CookieDeleteOptions & { readonly name: string }),
    options?: CookieDeleteOptions,
  ): void {
    const name = typeof nameOrOpts === "string" ? nameOrOpts : nameOrOpts.name
    const opts = typeof nameOrOpts === "string" ? options : nameOrOpts
    assertSafeName(name)
    this.#cookies.delete(name)
    let out = `${name}=`
    if (opts?.domain !== undefined && opts.domain !== "") {
      assertSafeAttr("domain", opts.domain)
      out += `; Domain=${opts.domain}`
    }
    const path = opts?.path ?? "/"
    if (path !== "") {
      assertSafeAttr("path", path)
      out += `; Path=${path}`
    }
    out += `; Expires=${EPOCH_GMT}; SameSite=Lax`
    ;(this.#pending ??= new Map()).set(name, out)
  }

  toSetCookieHeaders(): string[] {
    return this.#pending === null ? [] : [...this.#pending.values()]
  }

  toJSON(): Record<string, string> {
    const out: Record<string, string> = Object.create(null)
    this.#cookies.forEach((v, k) => {
      out[k] = v
    })
    return out
  }

  entries(): IterableIterator<[string, string]> {
    return this.#cookies.entries()
  }

  keys(): IterableIterator<string> {
    return this.#cookies.keys()
  }

  values(): IterableIterator<string> {
    return this.#cookies.values()
  }

  forEach(callback: (value: string, key: string) => void): void {
    this.#cookies.forEach((v, k) => callback(v, k))
  }

  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.#cookies[Symbol.iterator]()
  }
}
