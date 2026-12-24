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

export class Router<T extends RouteLike = Route> {
  readonly #root = makeNode<T>()
  readonly #statics = new Map<string, SlotMap<T>>()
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
    } else {
      this.#hasDynamic = true
    }
  }

  findStatic(method: string, pathname: string): T | null {
    return slotFor(this.#statics.get(pathname) ?? null, method)
  }

  allow(pathname: string): string | null {
    if (
      !this.#statics.has(pathname) &&
      (!this.#hasDynamic || walk(this.#root, pathname, ANY) === null)
    ) {
      return null
    }
    const methods = METHODS.filter((m) => this.find(m, pathname) !== null)
    if (methods.length === 0) return null
    if (!methods.includes("OPTIONS")) methods.push("OPTIONS")
    return methods.join(", ")
  }

  find(method: HttpMethod, pathname: string): MatchResult<T> | null {
    const hit = this.findStatic(method, pathname)
    if (hit !== null) return { route: hit, params: EMPTY_PARAMS }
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
export function shadowedPaths(paths: readonly string[]): ReadonlySet<string> {
  const ours: Array<readonly SegmentShape[]> = []
  for (const p of paths) if (!isBunNativePath(p)) ours.push(shapeOf(p))
  if (ours.length === 0) return EMPTY_SET
  const native = new Map<string, readonly SegmentShape[]>()
  for (const p of paths) if (hasPathParams(p) && isBunNativePath(p)) native.set(p, shapeOf(p))
  if (native.size === 0) return EMPTY_SET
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

function walk<T extends RouteLike>(
  root: TrieNode<T>,
  pathname: string,
  method: string,
): MatchResult<T> | null {
  const entries: [string, string][] = []
  const len = pathname.length
  const go = (node: TrieNode<T>, i: number): T | null => {
    if (i > len) return slotFor(node.slots, method)
    let j = i
    while (j < len && pathname.charCodeAt(j) !== 47) j++
    const seg = pathname.slice(i, j)
    const next = j + 1

    const stat = node.statics?.get(seg)
    if (stat) {
      const r = go(stat, next)
      if (r !== null) return r
    }
    if (node.mixed) {
      for (const mp of node.mixed) {
        const m = mp.regex.exec(seg)
        if (!m) continue
        const mark = entries.length
        for (let k = 0; k < mp.names.length; k++) {
          entries.push([mp.names[k]!, m[k + 1] === undefined ? "" : decodeSeg(m[k + 1]!)])
        }
        const r = go(mp.node, next)
        if (r !== null) return r
        entries.length = mark
      }
    }
    if (node.param && seg !== "") {
      const mark = entries.length
      entries.push([node.param.name, decodeSeg(seg)])
      const r = go(node.param.node, next)
      if (r !== null) return r
      entries.length = mark
    }
    if (node.wild && i < len) {
      const r = slotFor(node.wild.slots, method)
      if (r !== null) {
        entries.push(["*", decodeSeg(pathname.slice(i))])
        return r
      }
    }
    return null
  }
  const start = pathname.charCodeAt(0) === 47 ? 1 : 0
  const route = start >= len ? slotFor(root.slots, method) : go(root, start)
  if (route === null) return null
  return { route, params: entries.length === 0 ? EMPTY_PARAMS : Object.fromEntries(entries) }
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
