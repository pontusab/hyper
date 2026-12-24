import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import { memoryStore } from "../store.ts"

const response = { status: 200, headers: {}, body: "", createdAt: 0 }

afterEach(() => setSystemTime())

describe("memoryStore expiry", () => {
  test("reclaims expired keys that are never read again", () => {
    const del = spyOn(Map.prototype, "delete")
    try {
      const store = memoryStore()
      const t0 = Date.now()
      setSystemTime(t0)
      for (let i = 0; i < 1000; i++) store.set(`old${i}`, response, 1000)
      setSystemTime(t0 + 10_000)
      del.mockClear()
      for (let i = 0; i < 1000; i++) store.set(`new${i}`, response, 60_000)
      const swept = new Set(
        del.mock.calls.map((c) => c[0]).filter((k) => String(k).startsWith("old")),
      )
      expect(swept.size).toBe(1000)
    } finally {
      del.mockRestore()
    }
  })

  test("never drops live keys", () => {
    const store = memoryStore()
    store.lock("held", 60_000)
    for (let i = 0; i < 5000; i++) {
      store.lock(`k${i}`, 60_000)
      store.set(`k${i}`, response, 60_000)
    }
    expect(store.lock("held", 60_000)).toBe(false)
    for (let i = 0; i < 5000; i++) expect(store.get(`k${i}`)).toBe(response)
  })

  test("enforces maxBytes budget and drops entries larger than maxBytes", () => {
    const store = memoryStore({ maxBytes: 1024 })
    const big = { status: 200, headers: {}, body: "x".repeat(2000), createdAt: 0 }
    store.set("too-big", big, 60_000)
    expect(store.get("too-big")).toBeUndefined()

    const medium = { status: 200, headers: {}, body: "a".repeat(200), createdAt: 0 }
    store.set("k1", medium, 60_000)
    store.set("k2", medium, 60_000)
    // k1 + k2 exceeds 1024 bytes (overhead + UTF-16 body bytes), so oldest is evicted.
    expect(store.get("k1")).toBeUndefined()
    expect(store.get("k2")).toEqual(medium)
  })
})
