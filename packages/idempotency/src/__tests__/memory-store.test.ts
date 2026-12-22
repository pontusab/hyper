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
})
