/**
 * Trie + O(1) static-map router mirroring `Bun.serve({ routes })` precedence:
 * static > mixed intra-segment pattern > `:param` > `*` wildcard.
 */

import type { HttpMethod, Route } from "../types.ts"

export interface RouteLike {
  readonly method: HttpMethod
  readonly path: string
}

export interface MatchResult<T extends RouteLike = Route> {
  readonly route: T
  readonly params: Record<string, string>
}

type SlotMap<T> = Partial<Record<HttpMethod, T>>

const ANY = "*"
const METHODS: readonly HttpMethod[] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
const EMPTY_SET: ReadonlySet<string> = /* @__PURE__ */ new Set()
const PURE_PARAM_RE = /^:([A-Za-z_]\w*)$/
const MIXED_TOKEN_RE = /:([A-Za-z_]\w*)|[^:]+/g

export const EMPTY_PARAMS: Record<string, string> = /* @__PURE__ */ Object.freeze(
  Object.create(null) as Record<string, string>,
) as Record<string, string>

// RFC 9110: HEAD automatically falls back to GET when no explicit HEAD route exists.
const slotFor = <T>(slots: SlotMap<T> | null, method: string): T | null =>
  !slots
    ? null
    : method === ANY
      ? (Object.values(slots).find((v) => v !== undefined) ?? null)
      : (slots[method as HttpMethod] ?? (method === "HEAD" ? (slots.GET ?? null) : null))

interface MixedParam<T extends RouteLike> {
  readonly pattern: string
  readonly regex: RegExp
  readonly names: readonly string[]
  readonly literalChars: number
  readonly node: TrieNode<T>
}

interface TrieNode<T extends RouteLike> {
  statics: Map<string, TrieNode<T>> | null
  param: { readonly name: string; readonly node: TrieNode<T> } | null
  mixed: MixedParam<T>[] | null
  wild: TrieNode<T> | null
  slots: SlotMap<T> | null
}

const makeNode = <T extends RouteLike>(): TrieNode<T> => ({
  statics: null,
  param: null,
  mixed: null,
  wild: null,
  slots: null,
})

// Synchronous single-slot miss flag: `walk()` never yields, so this avoids
// allocating a `{ route, params, sawOtherMethod }` wrapper on every 404.
let lastWalkSawAnySlot = false

/** True if the immediately preceding `findDynamic()` miss saw another verb at the same path. */
export const lastRouterMissSawOtherMethod = (): boolean => lastWalkSawAnySlot

export class Router<T extends RouteLike = Route> {
  readonly #root = makeNode<T>()
  readonly #statics = new Map<string, SlotMap<T>>()
  readonly #staticGet = new Map<string, T>()
  readonly #staticPost = new Map<string, T>()
  #hasDynamic = false

  add(route: T): void {
    let isStatic = true
    let cur = this.#root
    for (const seg of splitPath(route.path)) {
      if (seg.charCodeAt(0) === 42) {
        isStatic = false
        cur = cur.wild ??= makeNode<T>()
        break
      }
      const parsed = parseSegment(seg)
      if (parsed === null) {
        const map = (cur.statics ??= new Map())
        let child = map.get(seg)
        if (!child) map.set(seg, (child = makeNode<T>()))
        cur = child
        continue
      }
      isStatic = false
      if (parsed.pure !== null) {
        if (!cur.param) cur.param = { name: parsed.pure, node: makeNode<T>() }
        else if (cur.param.name !== parsed.pure) {
          throw new Error(
            `Route conflict: ${route.path} has param :${parsed.pure} but trie already uses :${cur.param.name}`,
          )
        }
        cur = cur.param.node
        continue
      }
      const list = (cur.mixed ??= [])
      const existing = list.find((m) => m.pattern === seg)
      if (existing) {
        cur = existing.node
        continue
      }
      const node = makeNode<T>()
      list.push({
        pattern: seg,
        regex: parsed.regex!,
        names: parsed.names,
        literalChars: parsed.literalChars,
        node,
      })
      list.sort((a, b) => b.literalChars - a.literalChars)
      cur = node
    }

    const slots = (cur.slots ??= {})
    if (slots[route.method] !== undefined) {
      throw new Error(`Duplicate route: ${route.method} ${route.path}`)
    }
    slots[route.method] = route

    if (isStatic) {
      const p = route.path
      const norm = p === "" || p === "/" ? "/" : p.charCodeAt(0) === 47 ? p : `/${p}`
      let s = this.#statics.get(norm)
      if (!s) this.#statics.set(norm, (s = {}))
      s[route.method] = route
      if (route.method === "GET") this.#staticGet.set(norm, route)
      else if (route.method === "POST") this.#staticPost.set(norm, route)
    } else {
      this.#hasDynamic = true
    }
  }

  /**
   * Look up static routes for `pathname`. Returns `undefined` when no static
   * route is registered for `pathname`, or the matched route / `null` (405).
   */
  matchStatic(method: string, pathname: string): T | null | undefined {
    if (method === "GET") {
      const hit = this.#staticGet.get(pathname)
      if (hit !== undefined) return hit
      return this.#statics.has(pathname) ? null : undefined
    }
    if (method === "POST") {
      const hit = this.#staticPost.get(pathname)
      if (hit !== undefined) return hit
      return this.#statics.has(pathname) ? null : undefined
    }
    const slots = this.#statics.get(pathname)
    return slots === undefined ? undefined : slotFor(slots, method)
  }

  findDynamic(method: HttpMethod, pathname: string): MatchResult<T> | null {
    lastWalkSawAnySlot = false
    return this.#hasDynamic ? walk(this.#root, pathname, method) : null
  }

  allow(pathname: string): string | null {
    if (!this.#hasDynamic) {
      const slots = this.#statics.get(pathname)
      if (slots === undefined) return null
      const methods: string[] = []
      for (let i = 0; i < METHODS.length; i++) {
        const m = METHODS[i]!
        if (slotFor(slots, m) !== null) methods.push(m)
      }
      if (methods.length === 0) return null
      if (slots.OPTIONS === undefined) methods.push("OPTIONS")
      return methods.join(", ")
    }
    if (!this.#statics.has(pathname) && walk(this.#root, pathname, ANY) === null) {
      return null
    }
    const methods = METHODS.filter((m) => this.find(m, pathname) !== null)
    if (methods.length === 0) return null
    if (!methods.includes("OPTIONS")) methods.push("OPTIONS")
    return methods.join(", ")
  }

  find(method: HttpMethod, pathname: string): MatchResult<T> | null {
    const hit = this.matchStatic(method, pathname)
    if (hit !== undefined && hit !== null) return { route: hit, params: EMPTY_PARAMS }
    return this.#hasDynamic ? walk(this.#root, pathname, method) : null
  }

  *all(): IterableIterator<T> {
    function* visit(n: TrieNode<T>): IterableIterator<T> {
      if (n.slots) for (const r of Object.values(n.slots)) if (r !== undefined) yield r
      if (n.statics) for (const c of n.statics.values()) yield* visit(c)
      if (n.param) yield* visit(n.param.node)
      if (n.mixed) for (const m of n.mixed) yield* visit(m.node)
      if (n.wild) yield* visit(n.wild)
    }
    yield* visit(this.#root)
  }
}

export const isBunNativePath = (path: string): boolean =>
  splitPath(path).every(
    (s) => s.charCodeAt(0) !== 42 && (s.indexOf(":") === -1 || PURE_PARAM_RE.test(s)),
  )

interface SegmentShape {
  readonly rank: 0 | 1 | 2 | 3
  readonly text: string
  readonly regex: RegExp | null
}

const shapeOf = (path: string): readonly SegmentShape[] =>
  splitPath(path).map((text) => {
    if (text.charCodeAt(0) === 42) return { rank: 3, text, regex: null }
    const p = parseSegment(text)
    return p === null
      ? { rank: 0, text, regex: null }
      : p.pure !== null
        ? { rank: 2, text, regex: null }
        : { rank: 1, text, regex: p.regex }
  })

/**
 * Returns Bun-native `:param` paths that a higher-precedence non-native pattern
 * (mixed-segment or wildcard) can match, so `buildBunRoutes` keeps them on `fetch()`.
 */
export function shadowedPaths(paths: Iterable<string>): ReadonlySet<string> {
  const ours: Array<readonly SegmentShape[]> = []
  const paramPaths: string[] = []
  for (const p of paths) {
    if (!isBunNativePath(p)) ours.push(shapeOf(p))
    else if (hasPathParams(p)) paramPaths.push(p)
  }
  if (ours.length === 0 || paramPaths.length === 0) return EMPTY_SET
  const native = new Map<string, readonly SegmentShape[]>()
  for (const p of paramPaths) native.set(p, shapeOf(p))
  const shadowed = new Set<string>()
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

function winsOver(a: readonly SegmentShape[], b: readonly SegmentShape[]): boolean {
  let order = 0
  for (let i = 0; ; i++) {
    const x = a[i]
    const y = b[i]
    if (!x && !y) return order < 0
    if (!x || !y) return false
    if (order === 0) order = x.rank - y.rank
    if (x.rank === 3) return order < 0
    if (x.rank === 0 && y.rank === 0 && x.text !== y.text) return false
    if (x.regex !== null && y.rank === 0 && !x.regex.test(y.text)) return false
  }
}

export const hasPathParams = (path: string): boolean => path.indexOf(":") !== -1

function splitPath(path: string): string[] {
  const s = path.charCodeAt(0) === 47 ? path.slice(1) : path
  return s === "" ? [] : s.split("/")
}

function nextSlash(s: string, i: number, len: number): number {
  while (i < len && s.charCodeAt(i) !== 47) i++
  return i
}

function walk<T extends RouteLike>(
  root: TrieNode<T>,
  pathname: string,
  method: string,
): MatchResult<T> | null {
  const len = pathname.length
  let i = pathname.charCodeAt(0) === 47 ? 1 : 0
  let node = root
  let params: Record<string, string> | null = null

  if (i < len) {
    // Flat iterative fast path for unambiguous static/:param chains (0 closures, 0 arrays).
    while (i <= len) {
      const j = nextSlash(pathname, i, len)
      const seg = pathname.slice(i, j)
      const stat = node.statics?.get(seg)
      const param = seg !== "" ? node.param : null
      if (node.mixed !== null || node.wild !== null || (stat !== undefined && param !== null)) {
        const route = walkBacktrack(node, pathname, len, i, method, (params ??= {}))
        return route === null ? null : { route, params }
      }
      if (stat !== undefined) {
        node = stat
      } else if (param !== null) {
        ;(params ??= {})[param.name] = decodeSeg(seg)
        node = param.node
      } else {
        return null
      }
      i = j + 1
    }
  }

  if (node.slots === null) return null
  lastWalkSawAnySlot = true
  const hit = slotFor(node.slots, method)
  return hit === null ? null : { route: hit, params: params ?? EMPTY_PARAMS }
}

function restoreParam(params: Record<string, string>, name: string, prev: string | undefined) {
  if (prev === undefined) delete params[name]
  else params[name] = prev
}

function walkBacktrack<T extends RouteLike>(
  node: TrieNode<T>,
  pathname: string,
  len: number,
  i: number,
  method: string,
  params: Record<string, string>,
): T | null {
  if (i > len) {
    if (node.slots === null) return null
    lastWalkSawAnySlot = true
    return slotFor(node.slots, method)
  }
  const j = nextSlash(pathname, i, len)
  const seg = pathname.slice(i, j)
  const next = j + 1

  const stat = node.statics?.get(seg)
  if (stat !== undefined) {
    const r = walkBacktrack(stat, pathname, len, next, method, params)
    if (r !== null) return r
  }
  if (node.mixed !== null) {
    for (const mp of node.mixed) {
      const m = mp.regex.exec(seg)
      if (m === null) continue
      const saved: Array<[string, string | undefined]> = []
      for (let k = 0; k < mp.names.length; k++) {
        const name = mp.names[k]!
        saved.push([name, Object.hasOwn(params, name) ? params[name] : undefined])
        params[name] = m[k + 1] === undefined ? "" : decodeSeg(m[k + 1]!)
      }
      const r = walkBacktrack(mp.node, pathname, len, next, method, params)
      if (r !== null) return r
      for (const [name, prev] of saved) restoreParam(params, name, prev)
    }
  }
  if (node.param !== null && seg !== "") {
    const { name, node: child } = node.param
    const prev = Object.hasOwn(params, name) ? params[name] : undefined
    params[name] = decodeSeg(seg)
    const r = walkBacktrack(child, pathname, len, next, method, params)
    if (r !== null) return r
    restoreParam(params, name, prev)
  }
  if (node.wild !== null && i < len && node.wild.slots !== null) {
    lastWalkSawAnySlot = true
    const r = slotFor(node.wild.slots, method)
    if (r !== null) {
      params["*"] = decodeSeg(pathname.slice(i))
      return r
    }
  }
  return null
}

function decodeSeg(s: string): string {
  if (s.indexOf("%") === -1) return s
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

interface ParsedSegment {
  readonly pure: string | null
  readonly regex: RegExp | null
  readonly names: readonly string[]
  readonly literalChars: number
}

function parseSegment(seg: string): ParsedSegment | null {
  if (seg.indexOf(":") === -1) return null
  const pure = PURE_PARAM_RE.exec(seg)
  if (pure) return { pure: pure[1]!, regex: null, names: [], literalChars: 0 }
  const names: string[] = []
  let pattern = "^"
  let literalChars = 0
  for (const m of seg.matchAll(MIXED_TOKEN_RE)) {
    const param = m[1]
    if (param !== undefined) {
      if (names.includes(param)) throw new Error(`Duplicate param :${param} in segment "${seg}"`)
      names.push(param)
      pattern += "([^/]+?)"
    } else {
      const text = m[0]!
      pattern += RegExp.escape(text)
      literalChars += text.length
    }
  }
  return { pure: null, regex: new RegExp(`${pattern}$`), names, literalChars }
}
