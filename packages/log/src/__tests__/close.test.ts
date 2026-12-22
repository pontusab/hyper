import { heapStats } from "bun:jsc"
import { afterEach, expect, spyOn, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Hyper } from "@hyper/core"
import { type LogDrain, type LogEvent, axiomDrain, fileDrain, log } from "../index.ts"

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

test("closing the app sends what axiomDrain still holds", async () => {
  const sent: LogEvent[] = []
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    await Bun.sleep(10)
    sent.push(
      ...String(init?.body)
        .split("\n")
        .map((line) => JSON.parse(line) as LogEvent),
    )
    return new Response("{}")
  }) as never
  const drain = axiomDrain({ dataset: "d", token: "t", flushIntervalMs: 60_000 })
  const app = new Hyper().use(log({ drains: [drain] })).get("/", () => "ok")
  await app.fetch(new Request("http://x/"))
  expect(sent).toHaveLength(0)
  await app.close()
  expect(sent).toHaveLength(1)

  // A batch already on its way counts too.
  drain.write({ ts: "", level: "info" })
  void drain.flush!()
  await drain.close!()
  expect(sent).toHaveLength(2)
})

test("a drain that fails to close doesn't stop the others", async () => {
  const errors = spyOn(console, "error").mockImplementation(() => {})
  const closed: string[] = []
  const drain = (name: string, more: Partial<LogDrain>): LogDrain => ({
    name,
    write() {},
    ...more,
  })
  const broken = () => {
    throw new Error("disk full")
  }
  const app = new Hyper()
    .use(
      log({
        drains: [
          drain("broken", { close: broken }),
          drain("flush", { flush: () => void closed.push("flush") }),
          drain("close", {
            flush: () => void closed.push("wrong"),
            close: () => void closed.push("close"),
          }),
          drain("neither", {}),
        ],
      }),
    )
    .get("/", () => "ok")
  await app.fetch(new Request("http://x/"))
  await app.close()
  expect(closed).toEqual(["flush", "close"])
  expect(String(errors.mock.calls[0]?.[0])).toContain("broken")
  errors.mockRestore()
})

test("fileDrain keeps writing after a flush with nothing to write", async () => {
  const dir = await mkdtemp(join(tmpdir(), "hyper-log-"))
  try {
    const path = join(dir, "app.log")
    const drain = fileDrain(path)
    await drain.flush!()
    await drain.write({ ts: "", level: "info", msg: "first" })
    await drain.flush!()
    void drain.write({ ts: "", level: "info", msg: "second" })
    void drain.write({ ts: "", level: "info", msg: "third" })
    await drain.close!()
    const lines = (await Bun.file(path).text()).trimEnd().split("\n")
    expect(lines.map((line) => JSON.parse(line).msg)).toEqual(["first", "second", "third"])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("axiomDrain doesn't hold on to batches it has sent", async () => {
  globalThis.fetch = (async () => new Response("{}")) as never
  const drain = axiomDrain({ dataset: "d", token: "t" })
  const arrays = (): number => {
    Bun.gc(true)
    return heapStats().objectTypeCounts.Array ?? 0
  }
  const before = arrays()
  for (let i = 0; i < 3000; i++) {
    void drain.write({ ts: "", level: "info" })
    await drain.flush!()
  }
  expect(arrays() - before).toBeLessThan(1000)
})
