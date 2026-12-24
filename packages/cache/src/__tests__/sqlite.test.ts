import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { sqliteCache } from "../sqlite.ts"

describe("@hyper/cache/sqlite", () => {
  test("roundtrips entries and persists headers/body/etag", async () => {
    const s = sqliteCache({ path: ":memory:", maxEntries: 10 })
    const body = new TextEncoder().encode("hello")
    await s.set("k1", {
      status: 200,
      headers: { "content-type": "text/plain" },
      body,
      etag: 'W/"abc"',
      createdAt: 1_000,
    })
    const got = await s.get("k1")
    expect(got?.status).toBe(200)
    expect(got?.headers["content-type"]).toBe("text/plain")
    expect(got?.etag).toBe('W/"abc"')
    expect(new TextDecoder().decode(got?.body)).toBe("hello")
    s.close()
  })

  test("evicts oldest when maxEntries exceeded", async () => {
    const s = sqliteCache({ path: ":memory:", maxEntries: 2 })
    const body = new Uint8Array([1])
    await s.set("a", { status: 200, headers: {}, body, etag: "a", createdAt: 1 })
    await s.set("b", { status: 200, headers: {}, body, etag: "b", createdAt: 2 })
    await s.set("c", { status: 200, headers: {}, body, etag: "c", createdAt: 3 })
    expect(await s.get("a")).toBeUndefined()
    expect(await s.get("b")).toBeDefined()
    expect(await s.get("c")).toBeDefined()
    s.close()
  })

  test("enforces ttlMs expiry, prunes expired rows in sweep, and supports disposal", async () => {
    const s = sqliteCache({ path: ":memory:", maxEntries: 10 })
    const body = new Uint8Array([1, 2, 3])
    await s.set("short", { status: 200, headers: {}, body, etag: "s", createdAt: Date.now() }, 15)
    expect(await s.get("short")).toBeDefined()
    await Bun.sleep(25)
    expect(await s.get("short")).toBeUndefined()
    s.sweep()
    await s[Symbol.asyncDispose]()
  })
})

test("creates the folder of its database", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hyper-cache-"))
  try {
    const store = sqliteCache({ path: join(dir, "new", "cache.sqlite") })
    expect(await store.get("missing")).toBeUndefined()
    store.close()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
