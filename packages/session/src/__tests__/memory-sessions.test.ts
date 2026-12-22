import { afterEach, describe, expect, setSystemTime, spyOn, test } from "bun:test"
import { memorySessions } from "../index.ts"

afterEach(() => setSystemTime())

describe("memorySessions expiry", () => {
  test("reclaims expired keys that are never read again", () => {
    const del = spyOn(Map.prototype, "delete")
    try {
      const store = memorySessions()
      const t0 = Date.now()
      setSystemTime(t0)
      for (let i = 0; i < 1000; i++) store.set(`old${i}`, { i }, 1000)
      setSystemTime(t0 + 10_000)
      del.mockClear()
      for (let i = 0; i < 1000; i++) store.set(`new${i}`, { i }, 60_000)
      const swept = new Set(
        del.mock.calls.map((c) => c[0]).filter((k) => String(k).startsWith("old")),
      )
      expect(swept.size).toBe(1000)
    } finally {
      del.mockRestore()
    }
  })

  test("never drops live keys", () => {
    const store = memorySessions()
    for (let i = 0; i < 5000; i++) store.set(`k${i}`, { i }, 60_000)
    for (let i = 0; i < 5000; i++) expect(store.get(`k${i}`)).toEqual({ i })
  })
})
