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
