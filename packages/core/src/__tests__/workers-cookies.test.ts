import { describe, expect, test } from "bun:test"
import { PortableCookieMap } from "../adapters/workers-cookies.ts"

/** Everything a caller can see after `change`, or the error it throws. */
function observe(map: Bun.CookieMap, change: (map: Bun.CookieMap) => void): unknown {
  try {
    change(map)
  } catch (error) {
    return `${(error as Error).name}: ${(error as Error).message}`
  }
  const each: string[] = []
  map.forEach((value, key) => each.push(`${key}=${value}`))
  return {
    headers: map.toSetCookieHeaders(),
    entries: [...map],
    keys: [...map.keys()],
    values: [...map.values()],
    each,
    size: map.size,
    json: JSON.stringify(map),
    a: map.get("a"),
    hasA: map.has("a"),
    missing: map.get("missing"),
  }
}

const HEADERS = [
  "",
  "a=1; b=2",
  "a=1;b=2",
  " a = 1 ; b",
  "a=1;;b=2",
  "a=1; a=2",
  "=x; c=3",
  "a=b=c",
  'q="x y"',
  "p=%C3%A5%20b",
  "bad=%E0%A4",
  "mixed=%C3%A5%zz",
  "é=1; z=2",
  "__proto__=x; a=1",
]

const CHANGES: Record<string, (map: Bun.CookieMap) => void> = {
  nothing: () => {},
  set: (m) => m.set("s", "v"),
  "set an existing cookie": (m) => m.set("a", "9"),
  "set twice": (m) => (m.set("s", "1"), m.set("s", "2")),
  "set an object": (m) => m.set({ name: "s", value: "v", path: "/y" }),
  "encode the value": (m) => m.set("s", 'å b;=,"%'),
  "line breaks in the value": (m) => m.set("s", "v\r\nset-cookie: x=y"),
  "every option": (m) =>
    m.set("s", "v", {
      path: "/x",
      domain: "example.com",
      maxAge: 60,
      httpOnly: true,
      secure: true,
      sameSite: "strict",
      partitioned: true,
    }),
  "expires as a date": (m) => m.set("s", "v", { expires: new Date(0) }),
  "expires in seconds": (m) => m.set("s", "v", { expires: 1_700_000_000 }),
  "max-age 0": (m) => m.set("s", "v", { maxAge: 0 }),
  "empty path": (m) => m.set("s", "v", { path: "" }),
  delete: (m) => m.delete("a"),
  "delete with options": (m) => m.delete("a", { path: "/x", domain: "example.com" }),
  "delete an object": (m) => m.delete({ name: "a", path: "/x" }),
  "delete a missing cookie": (m) => m.delete("zz"),
  "delete, then set": (m) => (m.delete("a"), m.set("a", "3")),
  "set, then delete": (m) => (m.set("s", "3"), m.delete("s")),
  "space in the name": (m) => m.set("a b", "v"),
  "line break in the name": (m) => m.set("a\r\n", "v"),
  "empty name": (m) => m.set("", "v"),
  "attribute in the path": (m) => m.set("s", "v", { path: "/; Domain=evil.example" }),
  "line break in the path": (m) => m.set("s", "v", { path: "/\r\nx: y" }),
  "attribute in the domain": (m) => m.set("s", "v", { domain: "a;b" }),
  "unknown sameSite": (m) => m.set("s", "v", { sameSite: "constructor" as "lax" }),
}

describe("PortableCookieMap behaves like Bun.CookieMap", () => {
  test.each(HEADERS)("parses %p", (header) => {
    expect(observe(new PortableCookieMap(header), () => {})).toEqual(
      observe(new Bun.CookieMap(header), () => {}),
    )
  })

  test.each(Object.entries(CHANGES))("%s", (_name, change) => {
    const header = "a=1; b=2"
    expect(observe(new PortableCookieMap(header), change)).toEqual(
      observe(new Bun.CookieMap(header), change),
    )
  })
})
