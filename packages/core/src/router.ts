/**
 * Monomorphic trie + O(1) static-map router mirroring `Bun.serve({ routes })`.
 *
 * Designed for both Bun's JIT and `bun compile` AOT:
 * - Static paths resolve in O(1) via a flat `Map<string, MethodSlots<T>>`
 *   before ever touching the trie.
 * - `MethodSlots` uses fixed class fields + `switch (method)` instead of
 *   computed-property indexing (`handlers[method]`), eliminating AOT
 *   `computed-name` slow lookups.
 * - Every field of `TrieNode`, `PureParam`, `MixedParam`, and `MethodSlots`
 *   is initialized in its constructor (zero `missing-field` AOT deopts).
 * - Param backtracking avoids `delete params[name]` (zero `changed-shape`
 *   / dictionary-mode transitions).
 */

import type { HttpMethod, Route } from "./types.ts"

export interface RouteLike {
  readonly method: HttpMethod
  readonly path: string
}

export interface MatchResult<T extends RouteLike = Route> {
  readonly route: T
  readonly params: Record<string, string>
}

/** Stands in for a method to match a path that has a route for any of them. */
const ANY_METHOD = "*"

const METHODS: readonly HttpMethod[] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]

export const EMPTY_PARAMS: Record<string, string> = Object.freeze(
  Object.create(null) as Record<string, string>,
) as Record<string, string>

/**
 * Fixed-slot method table — compiles to fixed-offset struct loads in
 * `bun compile` AOT instead of dynamic property lookups.
 */
export class MethodSlots<T extends RouteLike = Route> {
  get: T | null = null
  post: T | null = null
  put: T | null = null
  patch: T | null = null
  del: T | null = null
  head: T | null = null
  options: T | null = null

  lookup(method: string): T | null {
    switch (method) {
      case "GET":
        return this.get
      case "POST":
        return this.post
      case "PUT":
        return this.put
      case "PATCH":
        return this.patch
      case "DELETE":
        return this.del
      case "HEAD":
        return this.head ?? this.get
      case "OPTIONS":
        return this.options
      default:
        return null
    }
  }

  getExact(method: HttpMethod): T | null {
    switch (method) {
      case "GET":
        return this.get
      case "POST":
        return this.post
      case "PUT":
        return this.put
      case "PATCH":
        return this.patch
      case "DELETE":
        return this.del
      case "HEAD":
        return this.head
      case "OPTIONS":
        return this.options
    }
  }

  set(method: HttpMethod, route: T): void {
    switch (method) {
      case "GET":
        this.get = route
        return
      case "POST":
        this.post = route
        return
      case "PUT":
        this.put = route
        return
      case "PATCH":
        this.patch = route
        return
      case "DELETE":
        this.del = route
        return
      case "HEAD":
        this.head = route
        return
      case "OPTIONS":
        this.options = route
        return
    }
  }

  values(): T[] {
    const out: T[] = []
    if (this.get !== null) out.push(this.get)
    if (this.post !== null) out.push(this.post)
    if (this.put !== null) out.push(this.put)
    if (this.patch !== null) out.push(this.patch)
    if (this.del !== null) out.push(this.del)
    if (this.head !== null) out.push(this.head)
    if (this.options !== null) out.push(this.options)
    return out
  }
}

interface PureParam<T extends RouteLike> {
  readonly name: string
  readonly node: TrieNode<T>
}

interface MixedParam<T extends RouteLike> {
  readonly pattern: string
  readonly regex: RegExp
  readonly names: readonly string[]
  readonly literalChars: number
  readonly node: TrieNode<T>
}

class TrieNode<T extends RouteLike> {
  readonly statics: Map<string, TrieNode<T>> = new Map()
  pureParam: PureParam<T> | null = null
  mixedParams: MixedParam<T>[] | null = null
  wildcard: TrieNode<T> | null = null
  slots: MethodSlots<T> | null = null
}

class WalkHit<T extends RouteLike> {
  readonly node: TrieNode<T>
  readonly params: Record<string, string> | null
  constructor(node: TrieNode<T>, params: Record<string, string> | null) {
    this.node = node
    this.params = params
  }
}

export class Router<T extends RouteLike = Route> {
  readonly #root: TrieNode<T> = new TrieNode<T>()
  readonly #staticRoutes: Map<string, MethodSlots<T>> = new Map()
  #hasDynamic = false

  add(route: T): void {
    const segments = splitPath(route.path)
    let isStaticPath = true
    let cur = this.#root
    for (let s = 0; s < segments.length; s++) {
      const seg = segments[s]!
      if (seg === "*" || seg.startsWith("*")) {
        isStaticPath = false
        if (cur.wildcard === null) cur.wildcard = new TrieNode<T>()
        cur = cur.wildcard
        break
      }
      const parsed = parsePatternSegment(seg)
      if (parsed === null) {
        let child = cur.statics.get(seg)
        if (child === undefined) {
          child = new TrieNode<T>()
          cur.statics.set(seg, child)
        }
        cur = child
        continue
      }
      isStaticPath = false
      if (parsed.isPure) {
        const pName = parsed.pureName
        if (cur.pureParam === null) {
          cur.pureParam = { name: pName, node: new TrieNode<T>() }
        } else if (cur.pureParam.name !== pName) {
          throw new Error(
            `Route conflict: ${route.path} has param :${pName} but trie already uses :${cur.pureParam.name}`,
          )
        }
        cur = cur.pureParam.node
        continue
      }
      // Mixed pattern — multiple may coexist at the same depth.
      if (cur.mixedParams === null) cur.mixedParams = []
      let existing: MixedParam<T> | null = null
      for (let m = 0; m < cur.mixedParams.length; m++) {
        if (cur.mixedParams[m]!.pattern === seg) {
          existing = cur.mixedParams[m]!
          break
        }
      }
      if (existing !== null) {
        cur = existing.node
        continue
      }
      const slot: MixedParam<T> = {
        pattern: seg,
        regex: parsed.regex!,
        names: parsed.names,
        literalChars: parsed.literalChars,
        node: new TrieNode<T>(),
      }
      cur.mixedParams.push(slot)
      // Most specific (highest literal count) first; ties keep registration order.
      cur.mixedParams.sort((a, b) => b.literalChars - a.literalChars)
      cur = slot.node
    }

    if (cur.slots === null) cur.slots = new MethodSlots<T>()
    if (cur.slots.getExact(route.method) !== null) {
      throw new Error(`Duplicate route: ${route.method} ${route.path}`)
    }
    cur.slots.set(route.method, route)

    if (isStaticPath) {
      const normalized = normalizeStaticPath(route.path)
      let staticSlots = this.#staticRoutes.get(normalized)
      if (staticSlots === undefined) {
        staticSlots = new MethodSlots<T>()
        this.#staticRoutes.set(normalized, staticSlots)
      }
      staticSlots.set(route.method, route)
    } else {
      this.#hasDynamic = true
    }
  }

  /** Fast O(1) static-only lookup (returns route directly with zero MatchResult alloc). */
  findStatic(method: string, pathname: string): T | null {
    const slots = this.#staticRoutes.get(pathname)
    if (slots === undefined) return null
    return slots.lookup(method)
  }

  /** `Allow` header value for a path, or null when no route has it. */
  allow(pathname: string): string | null {
    // Most requests that end up here have no route at all, and one walk is enough to tell.
    if (
      !this.#staticRoutes.has(pathname) &&
      (!this.#hasDynamic || !walkInline(this.#root, pathname, ANY_METHOD)?.node.slots)
    ) {
      return null
    }
    const methods = METHODS.filter((m) => this.find(m, pathname) !== null)
    if (methods.length === 0) return null
    if (!methods.includes("OPTIONS")) methods.push("OPTIONS")
    return methods.join(", ")
  }

  /**
   * Finds the most specific route that handles `method`. Like Bun's router, a path that
   * matches but lacks the method doesn't hide a less specific one that has it.
   */
  find(method: HttpMethod, pathname: string): MatchResult<T> | null {
    // O(1) exact static map fast path — skips string slicing & trie walk.
    const staticSlots = this.#staticRoutes.get(pathname)
    if (staticSlots !== undefined) {
      const hit = staticSlots.lookup(method)
      if (hit !== null) return { route: hit, params: EMPTY_PARAMS }
    }
    if (!this.#hasDynamic) return null

    const matched = walkInline(this.#root, pathname, method)
    if (matched === null || matched.node.slots === null) return null
    const route = matched.node.slots.lookup(method)
    if (route === null) return null
    return { route, params: matched.params ?? EMPTY_PARAMS }
  }

  /** Enumerate all routes for introspection. */
  *all(): Generator<T> {
    yield* enumerate(this.#root)
  }
}

/**
 * Returns true if `path` can be mounted natively in `Bun.serve({ routes })`
 * with exact matching semantics (static paths and pure `:param` segments).
 * Mixed intra-segment patterns (`/r/:slug.json`) and wildcards (`/*`) stay
 * on Hyper's `fetch` router.
 */
export function isBunNativePath(path: string): boolean {
  const segments = splitPath(path)
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!
    if (seg === "*" || seg.startsWith("*")) return false
    const parsed = parsePatternSegment(seg)
    if (parsed !== null && !parsed.isPure) return false
  }
  return true
}

/**
 * Paths Bun can't be given, because a pattern or wildcard only Hyper's router knows should win
 * for some of the same URLs. With `/files/:id` and `/files/:name.json`, Bun would send
 * `/files/a.json` to the first.
 */
export function shadowedPaths(paths: readonly string[]): ReadonlySet<string> {
  const ours = paths.filter((p) => !isBunNativePath(p)).map(shapeOf)
  const native = new Map<string, readonly SegmentShape[]>()
  for (const p of paths) if (isBunNativePath(p) && hasPathParams(p)) native.set(p, shapeOf(p))
  const shadowed = new Set<string>()
  // A path that moves to Hyper's router can in turn be hidden by one that stayed.
  for (let i = 0; i < ours.length; i++) {
    for (const [path, shape] of native) {
      if (!winsOver(ours[i]!, shape)) continue
      native.delete(path)
      shadowed.add(path)
      ours.push(shape)
    }
  }
  return shadowed
}

/** Lower ranks match first: static, pattern, param, wildcard. */
interface SegmentShape {
  readonly rank: 0 | 1 | 2 | 3
  readonly text: string
  readonly regex: RegExp | null
}

function shapeOf(path: string): readonly SegmentShape[] {
  return splitPath(path).map((text) => {
    if (text.startsWith("*")) return { rank: 3, text, regex: null }
    const parsed = parsePatternSegment(text)
    if (parsed === null) return { rank: 0, text, regex: null }
    return parsed.isPure ? { rank: 2, text, regex: null } : { rank: 1, text, regex: parsed.regex }
  })
}

/** Whether some URL matches both, and `a` is the more specific of the two. */
function winsOver(a: readonly SegmentShape[], b: readonly SegmentShape[]): boolean {
  let order = 0
  for (let i = 0; ; i++) {
    const x = a[i]
    const y = b[i]
    if (x === undefined && y === undefined) return order < 0
    if (x === undefined || y === undefined) return false
    if (order === 0) order = x.rank - y.rank
    if (x.rank === 3) return order < 0
    if (x.rank === 0 && y.rank === 0 && x.text !== y.text) return false
    if (x.regex !== null && y.rank === 0 && !x.regex.test(y.text)) return false
  }
}

/** Returns true if `path` has at least one `:param` segment. */
export function hasPathParams(path: string): boolean {
  return path.indexOf(":") !== -1
}

function normalizeStaticPath(path: string): string {
  if (path === "" || path === "/") return "/"
  return path.startsWith("/") ? path : `/${path}`
}

function splitPath(path: string): string[] {
  let i = path.charCodeAt(0) === 47 /* '/' */ ? 1 : 0
  const len = path.length
  if (i >= len) return []
  const out: string[] = []
  while (i <= len) {
    const slash = path.indexOf("/", i)
    if (slash < 0) {
      out.push(path.slice(i))
      break
    }
    out.push(path.slice(i, slash))
    i = slash + 1
  }
  return out
}

/**
 * Zero-allocation walker for the static prefix of dynamic paths.
 */
function walkInline<T extends RouteLike>(
  root: TrieNode<T>,
  pathname: string,
  method: string,
): WalkHit<T> | null {
  let i = pathname.charCodeAt(0) === 47 /* '/' */ ? 1 : 0
  const len = pathname.length
  let node: TrieNode<T> = root

  if (i >= len) return new WalkHit<T>(node, null)

  // `<=` keeps the empty segment after a trailing slash. Bun's router treats `/a/`
  // and `/a` as different paths, and guards that compare paths depend on that.
  while (i <= len) {
    let j = i
    while (j < len && pathname.charCodeAt(j) !== 47) j++
    const seg = pathname.slice(i, j)

    const stat = node.statics.get(seg)
    if (
      stat !== undefined &&
      node.pureParam === null &&
      node.mixedParams === null &&
      node.wildcard === null
    ) {
      node = stat
      i = j + 1
      continue
    }
    return walkWithParams(node, pathname, i, method)
  }
  return new WalkHit<T>(node, null)
}

function walkWithParams<T extends RouteLike>(
  startNode: TrieNode<T>,
  pathname: string,
  startIndex: number,
  method: string,
): WalkHit<T> | null {
  const keys: string[] = []
  const vals: string[] = []
  const hit = walkRecur(startNode, pathname, startIndex, method, keys, vals)
  if (hit === null) return null
  if (keys.length === 0) return new WalkHit<T>(hit, null)
  const params: Record<string, string> = {}
  for (let k = 0; k < keys.length; k++) {
    params[keys[k]!] = vals[k]!
  }
  return new WalkHit<T>(hit, params)
}

function handles<T extends RouteLike>(node: TrieNode<T>, method: string): boolean {
  return node.slots !== null && (method === ANY_METHOD || node.slots.lookup(method) !== null)
}

/**
 * Backtracking trie walker using parallel push/pop stacks (`keys`, `vals`)
 * instead of `delete params[name]`, avoiding dictionary-mode transitions.
 */
function walkRecur<T extends RouteLike>(
  node: TrieNode<T>,
  pathname: string,
  i: number,
  method: string,
  keys: string[],
  vals: string[],
): TrieNode<T> | null {
  const len = pathname.length
  if (i > len) return handles(node, method) ? node : null
  let j = i
  while (j < len && pathname.charCodeAt(j) !== 47) j++
  const seg = pathname.slice(i, j)
  const nextIndex = j + 1

  // 1) Static (most specific) wins first.
  const stat = node.statics.get(seg)
  if (stat !== undefined) {
    const r = walkRecur(stat, pathname, nextIndex, method, keys, vals)
    if (r !== null) return r
  }

  // 2a) Mixed-segment params first (most specific to least specific).
  const mixed = node.mixedParams
  if (mixed !== null) {
    for (let mIdx = 0; mIdx < mixed.length; mIdx++) {
      const mp = mixed[mIdx]!
      const m = mp.regex.exec(seg)
      if (m === null) continue
      const captured = mp.names
      const mark = keys.length
      for (let k = 0; k < captured.length; k++) {
        const name = captured[k]!
        const value = m[k + 1]
        keys.push(name)
        vals.push(value === undefined ? "" : decodeSegment(value))
      }
      const r = walkRecur(mp.node, pathname, nextIndex, method, keys, vals)
      if (r !== null) return r
      keys.length = mark
      vals.length = mark
    }
  }

  // 2b) Pure-segment param.
  const pure = node.pureParam
  if (pure !== null && seg !== "") {
    const mark = keys.length
    keys.push(pure.name)
    vals.push(decodeSegment(seg))
    const r = walkRecur(pure.node, pathname, nextIndex, method, keys, vals)
    if (r !== null) return r
    keys.length = mark
    vals.length = mark
  }

  // 3) Wildcard catch-all.
  if (node.wildcard !== null && i < len && handles(node.wildcard, method)) {
    keys.push("*")
    vals.push(decodeSegment(pathname.slice(i)))
    return node.wildcard
  }
  return null
}

/** Decode a segment, passing malformed escapes (`%zz`) through as Bun's router does. */
function decodeSegment(s: string): string {
  if (s.indexOf("%") === -1) return s
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

function* enumerate<T extends RouteLike>(node: TrieNode<T>): Generator<T> {
  if (node.slots !== null) {
    const list = node.slots.values()
    for (let i = 0; i < list.length; i++) yield list[i]!
  }
  for (const child of node.statics.values()) yield* enumerate(child)
  if (node.pureParam !== null) yield* enumerate(node.pureParam.node)
  if (node.mixedParams !== null) {
    for (let i = 0; i < node.mixedParams.length; i++) {
      yield* enumerate(node.mixedParams[i]!.node)
    }
  }
  if (node.wildcard !== null) yield* enumerate(node.wildcard)
}

// Pattern parsing (concrete class + null for static segments for AOT).

interface ParsedSegmentInfo {
  readonly isPure: boolean
  readonly pureName: string
  readonly regex: RegExp | null
  readonly names: readonly string[]
  readonly literalChars: number
}

const EMPTY_NAMES: readonly string[] = []
const IDENT_HEAD = /[A-Za-z_]/
const IDENT_REST = /[A-Za-z0-9_]/

function parsePatternSegment(seg: string): ParsedSegmentInfo | null {
  if (seg.indexOf(":") === -1) return null

  if (seg.length > 1 && seg.charCodeAt(0) === 58 /* ':' */) {
    let k = 1
    if (k < seg.length && IDENT_HEAD.test(seg.charAt(k))) {
      k++
      while (k < seg.length && IDENT_REST.test(seg.charAt(k))) k++
      if (k === seg.length) {
        return {
          isPure: true,
          pureName: seg.slice(1),
          regex: null,
          names: EMPTY_NAMES,
          literalChars: 0,
        }
      }
    }
  }

  const names: string[] = []
  let pattern = "^"
  let literalChars = 0
  let i = 0
  while (i < seg.length) {
    const ch = seg.charAt(i)
    if (ch === ":" && i + 1 < seg.length && IDENT_HEAD.test(seg.charAt(i + 1))) {
      let k = i + 1
      while (k < seg.length && IDENT_REST.test(seg.charAt(k))) k++
      const name = seg.slice(i + 1, k)
      if (names.includes(name)) {
        throw new Error(`Duplicate param :${name} in segment "${seg}"`)
      }
      names.push(name)
      pattern += "([^/]+?)"
      i = k
      continue
    }
    pattern += escapeRegexChar(ch)
    literalChars += 1
    i++
  }
  pattern += "$"
  return {
    isPure: false,
    pureName: "",
    regex: new RegExp(pattern),
    names,
    literalChars,
  }
}

const REGEX_META = new Set(".*+?^${}()|[]\\".split(""))
function escapeRegexChar(ch: string): string {
  return REGEX_META.has(ch) ? `\\${ch}` : ch
}
