import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { brotliDecompressSync, gunzipSync, zstdDecompressSync } from "node:zlib"
import { compressDir } from "../commands/compress.ts"

const BODY = "body { color: red }\n".repeat(200)
const dirs: string[] = []
afterEach(async () => {
  for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true })
})

async function project(files: Record<string, string | Uint8Array>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "hyper-compress-"))
  dirs.push(dir)
  for (const [path, body] of Object.entries(files)) {
    await mkdir(join(dir, path, ".."), { recursive: true })
    await writeFile(join(dir, path), body)
  }
  return dir
}

describe("hyper compress", () => {
  test("writes all three formats, and they decode to the original", async () => {
    const dir = await project({ "a.css": BODY, "deep/er/b.JS": BODY })
    const result = await compressDir(dir)
    expect(result.written).toHaveLength(6)
    for (const [ext, decode] of [
      [".zst", zstdDecompressSync],
      [".br", brotliDecompressSync],
      [".gz", gunzipSync],
    ] as const) {
      expect(decode(await readFile(join(dir, `a.css${ext}`))).toString()).toBe(BODY)
    }
    expect(result.smallestBytes).toBeLessThan(result.originalBytes)
  })

  test("skips images, hidden files, small files, symlinks, and its own output", async () => {
    const outside = await project({ "secret.txt": BODY })
    const dir = await project({
      "photo.png": BODY,
      ".env.json": BODY,
      ".git/config.txt": BODY,
      "small.css": "a{}",
    })
    await symlink(join(outside, "secret.txt"), join(dir, "link.txt"))
    await symlink(outside, join(dir, "folder"))
    expect((await compressDir(dir)).written).toEqual([])
    expect(await Bun.file(join(outside, "secret.txt.gz")).exists()).toBe(false)
  })

  test("a second run does nothing, and a changed file is compressed again", async () => {
    const dir = await project({ "a.css": BODY })
    await compressDir(dir)
    expect(await compressDir(dir)).toMatchObject({ written: [], upToDate: 3 })
    const changed = BODY.replaceAll("red", "blue")
    await writeFile(join(dir, "a.css"), changed)
    const later = new Date(Date.now() + 5000)
    await utimes(join(dir, "a.css"), later, later)
    expect((await compressDir(dir)).written).toHaveLength(3)
    expect(gunzipSync(await readFile(join(dir, "a.css.gz"))).toString()).toBe(changed)
  })

  test("removes outdated copies of files that no longer compress", async () => {
    const dir = await project({ "a.css": BODY })
    await compressDir(dir)
    await writeFile(join(dir, "a.css"), "a{}")
    await compressDir(dir)
    expect(await Bun.file(join(dir, "a.css.gz")).exists()).toBe(false)
  })

  test("the command reports a missing or wrong directory", async () => {
    const bin = join(import.meta.dir, "../bin.ts")
    for (const args of [[], ["./nope"]]) {
      const p = Bun.spawnSync(["bun", bin, "compress", ...args, "--json"], { cwd: tmpdir() })
      expect(p.exitCode).toBe(2)
      expect(JSON.parse(p.stdout.toString())).toHaveProperty("error")
    }
  })
})
