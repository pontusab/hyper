import { Database } from "bun:sqlite"
import { describe, expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sqliteIdempotency } from "../sqlite.ts"

describe("@hyper/idempotency/sqlite", () => {
  test("stores responses with TTL expiry", async () => {
    const s = sqliteIdempotency({ path: ":memory:" })
    await s.set(
      "k",
      { status: 201, headers: { a: "b" }, body: '{"ok":true}', createdAt: Date.now() },
      60_000,
    )
    const v = await s.get("k")
    expect(v?.status).toBe(201)
    expect(v?.headers.a).toBe("b")
    expect(v?.body).toBe('{"ok":true}')
    s.close()
  })

  test("lock() is single-flight within the TTL window", async () => {
    const s = sqliteIdempotency({ path: ":memory:" })
    expect(await s.lock("x", 1_000)).toBe(true)
    expect(await s.lock("x", 1_000)).toBe(false)
    await s.unlock("x")
    expect(await s.lock("x", 1_000)).toBe(true)
    s.close()
  })

  test("unlock only releases lock owned by caller and supports maxEntries + disposal", async () => {
    const s = sqliteIdempotency({ path: ":memory:", maxEntries: 2 })
    expect(await s.lock("k", 60_000, "owner-a")).toBe(true)
    await s.unlock("k", "owner-b")
    expect(await s.lock("k", 60_000, "owner-b")).toBe(false)
    await s.unlock("k", "owner-a")
    expect(await s.lock("k", 60_000, "owner-b")).toBe(true)

    await s.set("a", { status: 200, headers: {}, body: "1", createdAt: 1 }, 60_000)
    await s.set("b", { status: 200, headers: {}, body: "2", createdAt: 2 }, 60_000)
    await s.set("c", { status: 200, headers: {}, body: "3", createdAt: 3 }, 60_000)
    expect(await s.get("a")).toBeUndefined()
    expect(await s.get("b")).toBeDefined()
    expect(await s.get("c")).toBeDefined()

    await s[Symbol.asyncDispose]()
  })
})

test("adds the fingerprint column to a database made by an older version", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "hyper-idem-")), "store.db")
  const old = new Database(path)
  old.run(
    "CREATE TABLE hyper_idempotency (k TEXT PRIMARY KEY, status INTEGER NOT NULL, headers TEXT NOT NULL, body TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL)",
  )
  old.close()
  const s = sqliteIdempotency({ path })
  const value = { status: 200, headers: {}, body: "", createdAt: Date.now(), fingerprint: "abc" }
  await s.set("k", value, 60_000)
  expect((await s.get("k"))?.fingerprint).toBe("abc")
  s.close()
})
