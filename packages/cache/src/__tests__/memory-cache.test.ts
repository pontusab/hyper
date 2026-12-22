import { describe, expect, test } from "bun:test"
import { type CacheEntry, memoryCache } from "../index.ts"

const entry = (bytes = 10): CacheEntry => ({
  status: 200,
  headers: {},
  body: new Uint8Array(bytes),
  etag: "e",
  createdAt: 0,
})

describe("memoryCache", () => {
  test("evicts the least recently used entry at maxEntries", () => {
    const c = memoryCache({ maxEntries: 2 })
    c.set("a", entry())
    c.set("b", entry())
    c.get("a")
    c.set("c", entry())
    expect(c.get("b")).toBeUndefined()
    expect(c.get("a")).toBeDefined()
    expect(c.get("c")).toBeDefined()
  })

  test("keeps evicting in LRU order across many insertions", () => {
    const c = memoryCache({ maxEntries: 3 })
    c.set("pinned", entry())
    for (let i = 0; i < 1000; i++) {
      c.set(`k${i}`, entry())
      expect(c.get("pinned")).toBeDefined()
    }
    expect(c.get("k999")).toBeDefined()
    expect(c.get("k998")).toBeDefined()
    expect(c.get("k997")).toBeUndefined()
  })

  test("stays within maxBytes and refuses entries over the whole budget", () => {
    const c = memoryCache({ maxBytes: 5000 })
    c.set("a", entry(2000))
    c.set("b", entry(2000))
    c.set("c", entry(2000))
    expect(c.get("a")).toBeUndefined()
    expect(c.get("c")).toBeDefined()
    c.set("huge", entry(6000))
    expect(c.get("huge")).toBeUndefined()
    expect(c.get("c")).toBeDefined()
  })

  test("overwriting a key does not leak its byte count", () => {
    const c = memoryCache({ maxBytes: 5000 })
    for (let i = 0; i < 100; i++) c.set("a", entry(1000))
    c.set("b", entry(1000))
    expect(c.get("a")).toBeDefined()
    expect(c.get("b")).toBeDefined()
  })
})
