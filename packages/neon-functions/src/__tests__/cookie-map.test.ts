import { describe, expect, test } from "bun:test"
import { CookieMap } from "../cookie-map.ts"

/** Tests run under Bun, so the Node version is compared with the real `Bun.CookieMap`. */
type AnyMap = Pick<
  CookieMap,
  "get" | "has" | "set" | "delete" | "toJSON" | "toSetCookieHeaders" | "size"
>
const bunMap = (header: string): AnyMap => new Bun.CookieMap(header) as unknown as AnyMap
const ours = (header: string): AnyMap => new CookieMap(header)
const state = (m: AnyMap) => ({
  json: m.toJSON(),
  a: m.get("a"),
  hasA: m.has("a"),
  set: m.toSetCookieHeaders(),
})

const HEADERS = [
  "",
  "a=1; b=2",
  "a=%20x; bad; =y",
  'a=1; b="q"',
  "a = 1 ;b=x=y",
  "a=first; a=second",
]

const WRITES: Record<string, (m: AnyMap) => void> = {
  "a plain cookie": (m) => m.set("a", "1"),
  "flags and encoding": (m) =>
    m.set("a", "x y;é", { httpOnly: true, secure: true, sameSite: "strict", maxAge: 60 }),
  "path, domain, and partitioned": (m) =>
    m.set("a", "1", { path: "/x", domain: "example.com", partitioned: true }),
  "a Date expiry": (m) => m.set("a", "1", { expires: new Date(1_800_000_000_000) }),
  "a numeric expiry": (m) => m.set("a", "1", { expires: 1_800_000_000 }),
  "an options object": (m) => m.set({ name: "z", value: "9", sameSite: "none", secure: true }),
  "maxAge 0": (m) => m.set("a", "1", { maxAge: 0 }),
  "a delete": (m) => m.delete("a"),
  "a scoped delete": (m) => m.delete({ name: "a", path: "/x", domain: "example.com" }),
  "several writes": (m) => {
    m.set("a", "1")
    m.set("b", "2")
    m.set("a", "3")
    m.delete("b")
  },
}

describe("CookieMap matches Bun.CookieMap", () => {
  for (const header of HEADERS) {
    test(`parsing ${JSON.stringify(header)}`, () => {
      expect(state(ours(header))).toEqual(state(bunMap(header)))
    })
  }

  for (const [name, write] of Object.entries(WRITES)) {
    test(`writing ${name}`, () => {
      const [a, b] = [ours("a=0"), bunMap("a=0")]
      write(a)
      write(b)
      expect(state(a)).toEqual(state(b))
    })
  }

  test("rejects header injection", () => {
    for (const make of [ours, bunMap]) {
      expect(() => make("").set("a", "1", { path: "/;x" })).toThrow()
      expect(() => make("").set("a", "1", { domain: "a.test;x" })).toThrow()
      expect(() => make("").set("a\r\nb", "1")).toThrow()
    }
  })
})
