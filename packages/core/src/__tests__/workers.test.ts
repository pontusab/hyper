import { expect, test } from "bun:test"

/**
 * Runs in its own process: `workers()` replaces functions for the whole process, and the Bun ones it
 * replaces are made to fail here, as they do where Bun doesn't exist.
 */
const SCRIPT = `
  const missing = () => { throw new ReferenceError("Bun is not defined") }
  Bun.hash.xxHash3 = missing
  crypto.timingSafeEqual = missing

  const { Hyper, etag, timingSafeEqualStr } = await import("./src/index.ts")
  const { workers } = await import("./src/workers.ts")
  const worker = workers(
    new Hyper()
      .get("/", () => "hello")
      .get("/cookies", ({ cookies }) => {
        cookies().set("seen", "yes")
        return \`\${cookies().get("user")}, Bun's: \${cookies() instanceof Bun.CookieMap}\`
      }),
  )
  const cookies = await worker.fetch(new Request("https://x/cookies", { headers: { cookie: "user=ann" } }))
  const bytes = new TextEncoder().encode("-body-")

  console.log(JSON.stringify({
    body: await (await worker.fetch(new Request("https://x/"), { KV: {} }, {})).text(),
    cookies: [await cookies.text(), cookies.headers.get("set-cookie")],
    etag: etag("body"),
    sameForView: etag(bytes.subarray(1, 5)) === etag("body"),
    sameForBuffer: etag(bytes.slice(1, 5).buffer) === etag("body"),
    equal: [timingSafeEqualStr("a", "a"), timingSafeEqualStr("a", "b"), timingSafeEqualStr("a", "é")],
  }))
`

test("workers() needs no Bun functions", async () => {
  const child = Bun.spawn([process.execPath, "-e", SCRIPT], {
    cwd: `${import.meta.dir}/../..`,
    stderr: "pipe",
  })
  const [out, err] = await Promise.all([child.stdout.text(), child.stderr.text()])
  expect(err).toBe("")
  expect(JSON.parse(out)).toEqual({
    body: "hello",
    cookies: ["ann, Bun's: false", "seen=yes; Path=/; SameSite=Lax"],
    etag: expect.stringMatching(/^"[0-9a-f]{32}"$/),
    sameForView: true,
    sameForBuffer: true,
    equal: [true, false, false],
  })
})

test("apps on Bun don't bundle the adapter", async () => {
  const build = await Bun.build({
    entrypoints: [`${import.meta.dir}/../index.ts`],
    target: "bun",
    metafile: true,
  })
  expect(Object.keys(build.metafile?.inputs ?? {}).length).toBeGreaterThan(0)
  expect(
    Object.keys(build.metafile?.inputs ?? {}).some((path) => path.endsWith("workers.ts")),
  ).toBe(false)
})
