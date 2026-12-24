import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sqliteRateLimit } from "../sqlite.ts"

describe("@hyper/rate-limit/sqlite", () => {
  test("counts hits and blocks after limit", async () => {
    const s = sqliteRateLimit({ path: ":memory:" })
    const r1 = await s.take("ip:1", 2, 60_000)
    expect(r1.allowed).toBe(true)
    const r2 = await s.take("ip:1", 2, 60_000)
    expect(r2.allowed).toBe(true)
    const r3 = await s.take("ip:1", 2, 60_000)
    expect(r3.allowed).toBe(false)
    s.close()
  })

  test("independent keys are independent", async () => {
    const s = sqliteRateLimit({ path: ":memory:" })
    await s.take("ip:1", 1, 60_000)
    const other = await s.take("ip:2", 1, 60_000)
    expect(other.allowed).toBe(true)
    s.close()
  })

  test("resets expired window atomically, caps maxEntries, and supports disposal", async () => {
    const s = sqliteRateLimit({ path: ":memory:", maxEntries: 2 })
    expect((await s.take("k1", 1, 10)).allowed).toBe(true)
    expect((await s.take("k1", 1, 10)).allowed).toBe(false)
    await Bun.sleep(20)
    expect((await s.take("k1", 1, 60_000)).allowed).toBe(true)

    await s.take("k2", 1, 60_000)
    await s.take("k3", 1, 60_000)
    // Oldest-expiring entry was pruned when maxEntries (2) was exceeded.
    expect((await s.take("k1", 1, 60_000)).allowed).toBe(true)

    await s[Symbol.asyncDispose]()
  })
})

test("creates the folder of its database, and counts across connections", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hyper-rate-"))
  try {
    const path = join(dir, "new", "rate.sqlite")
    const a = sqliteRateLimit({ path })
    const b = sqliteRateLimit({ path })
    expect((await a.take("k", 2, 60_000)).allowed).toBe(true)
    expect((await b.take("k", 2, 60_000)).allowed).toBe(true)
    expect((await a.take("k", 2, 60_000)).allowed).toBe(false)
    a.close()
    b.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
