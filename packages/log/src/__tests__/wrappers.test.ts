import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { SQL } from "bun"
import { wrapAiModel } from "../ai.ts"
import { wrapBunSql } from "../bun-sql.ts"
import { createLogBuilder, memoryDrain, redact, wrapQueries } from "../index.ts"
import { prismaLogExtension } from "../prisma.ts"

function recorder() {
  const drain = memoryDrain()
  const log = createLogBuilder({
    drains: [drain],
    minLevel: "info",
    clock: () => 0,
    render: (e) => redact(e) as typeof e,
    sample: () => true,
    parentFields: { request_id: "r1" },
  })
  return { events: drain.events as Record<string, any>[], getLog: () => log }
}

describe("wrapBunSql", () => {
  const raw = new SQL("sqlite://:memory:")
  beforeAll(async () => {
    await raw`CREATE TABLE users (id INTEGER, name TEXT)`
  })
  afterAll(() => raw.close())

  test("logs each query once, whichever way it's run", async () => {
    const { events, getLog } = recorder()
    const sql = wrapBunSql(raw, getLog)
    const queries: [string, () => PromiseLike<any>, unknown][] = [
      ["template", () => sql`SELECT ${1} AS x`, [{ x: 1 }]],
      ["values()", () => sql`SELECT 1 AS x`.values(), [[1]]],
      ["insert helper", () => sql`INSERT INTO users ${sql({ id: 1, name: "Ada" })}`, []],
      ["fragment", () => sql`SELECT name FROM users ${sql`WHERE id = ${1}`}`, [{ name: "Ada" }]],
      ["unsafe()", () => sql.unsafe("SELECT 2 AS x"), [{ x: 2 }]],
    ]
    for (const [name, run, expected] of queries) {
      events.length = 0
      expect([...(await run())], name).toEqual(expected as never)
      expect(events, name).toHaveLength(1)
      expect(events[0]).toMatchObject({ scope: "db.query", request_id: "r1", level: "info" })
    }
  })

  test("transactions work, are logged, and still roll back", async () => {
    const { events, getLog } = recorder()
    const sql = wrapBunSql(raw, getLog)
    const failed = sql.begin(async (tx: typeof sql) => {
      await tx`INSERT INTO users ${tx({ id: 9, name: "Eve" })}`
      throw new Error("stop")
    })
    await expect(Promise.resolve(failed)).rejects.toThrow("stop")
    expect([...(await sql`SELECT * FROM users WHERE id = 9`)]).toEqual([])
    expect(events).toHaveLength(2)
  })

  test("a failing query is logged as an error and rejects as usual", async () => {
    const { events, getLog } = recorder()
    const sql = wrapBunSql(raw, getLog)
    await expect(Promise.resolve(sql`SELECT * FROM missing`)).rejects.toThrow(/missing/)
    expect(await sql`SELECT * FROM missing`.catch(() => "caught")).toBe("caught")
    expect(events.map((e) => e.level)).toEqual(["error", "error"])
    expect(events[0]!.err).toContain("missing")
  })

  test("works without a logger", async () => {
    expect([...(await wrapBunSql(raw, () => undefined)`SELECT 1 AS x`)]).toEqual([{ x: 1 }])
  })

  test("preserves this-binding for non-intercepted methods on target objects", () => {
    const { getLog } = recorder()
    const fnWithMethod = Object.assign(() => {}, {
      marker: "ok",
      checkThis() {
        return this.marker
      },
    })
    const wrapped = wrapBunSql(fnWithMethod, getLog)
    expect(wrapped.checkThis()).toBe("ok")
  })
})

test("wrapQueries times methods and keeps classes with private fields working", async () => {
  class Repo {
    #rows = [1, 2]
    get size() {
      return this.#rows.length
    }
    async list() {
      return this.#rows
    }
    async fail() {
      throw new Error("down")
    }
  }
  const { events, getLog } = recorder()
  const repo = wrapQueries(new Repo() as Repo & Record<string, any>, getLog)
  expect(repo.size).toBe(2)
  expect(await repo.list()).toEqual([1, 2])
  await expect(repo.fail()).rejects.toThrow("down")
  expect(events.map((e) => [e.method, e.level])).toEqual([
    ["list", "info"],
    ["fail", "error"],
  ])
})

test("wrapQueries captures getLog() at invocation time", async () => {
  const { events, getLog } = recorder()
  let active: ReturnType<typeof getLog> = getLog()
  const repo = wrapQueries(
    {
      async slow() {
        await Bun.sleep(10)
        return "done"
      },
    },
    () => active,
  )
  const pending = repo.slow()
  // Clear ambient logger before the promise settles; invocation-time logger must still record.
  active = undefined
  expect(await pending).toBe("done")
  expect(events).toHaveLength(1)
  expect(events[0]!.method).toBe("slow")
})

test("the Prisma extension times queries and rethrows", async () => {
  const { events, getLog } = recorder()
  const { $allOperations } = prismaLogExtension(getLog).query
  const call = (query: (a: unknown) => Promise<unknown>) =>
    $allOperations({ model: "User", operation: "findMany", args: { take: 1 }, query })
  expect(await call(async (a) => a)).toEqual({ take: 1 })
  await expect(call(() => Promise.reject(new Error("P2002")))).rejects.toThrow("P2002")
  expect(events.map((e) => [e.model, e.operation, e.level])).toEqual([
    ["User", "findMany", "info"],
    ["User", "findMany", "error"],
  ])
})

describe("wrapAiModel", () => {
  test.each([
    ["AI SDK 4", { promptTokens: 3, completionTokens: 4 }],
    ["AI SDK 5", { inputTokens: 3, outputTokens: 4 }],
    ["AI SDK 6", { inputTokens: { total: 3 }, outputTokens: { total: 4 } }],
  ])("logs the token counts of %s", async (_version, usage) => {
    const { events, getLog } = recorder()
    const parts = [
      { type: "text", text: "hi" },
      { type: "finish", usage },
    ]
    const model = wrapAiModel(
      {
        modelId: "m",
        provider: "p",
        doGenerate: async () => ({ text: "hi", usage }),
        doStream: async () => ({
          stream: new ReadableStream({
            start(c) {
              for (const part of parts) c.enqueue(part)
              c.close()
            },
          }),
        }),
      },
      getLog,
    )
    expect(await model.doGenerate()).toEqual({ text: "hi", usage })
    const { stream } = await model.doStream()
    expect(events).toHaveLength(1)
    expect(await Array.fromAsync(stream as never)).toEqual(parts)
    for (const [i, kind] of ["generate", "stream"].entries()) {
      expect(events[i]).toMatchObject({
        kind,
        modelId: "m",
        prompt_tokens: 3,
        completion_tokens: 4,
      })
      expect(JSON.stringify(events[i])).not.toContain("hi")
    }
  })

  test("emits on mid-stream error, consumer cancel, and preserves private-slot method binding", async () => {
    const { events, getLog } = recorder()
    class PrivateModel {
      readonly modelId = "m-priv"
      readonly provider = "p"
      #tag = "bound-ok"
      getTag() {
        return this.#tag
      }
      async doStream(mode: "error" | "cancel") {
        let i = 0
        return {
          stream: new ReadableStream({
            pull(controller) {
              if (mode === "error" && i === 1) {
                controller.error(new Error("stream broke"))
                return
              }
              controller.enqueue({ type: "text", text: `chunk-${i++}` })
            },
          }),
        }
      }
    }

    const wrapped = wrapAiModel(new PrivateModel(), getLog)
    expect(wrapped.getTag()).toBe("bound-ok")

    // Mid-stream error
    const errRes = await wrapped.doStream("error")
    const errReader = errRes.stream.getReader()
    expect((await errReader.read()).done).toBe(false)
    await expect(errReader.read()).rejects.toThrow("stream broke")

    // Mid-stream cancel
    const cancelRes = await wrapped.doStream("cancel")
    const cancelReader = cancelRes.stream.getReader()
    await cancelReader.read()
    await cancelReader.cancel("client left")

    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ kind: "stream", level: "error" })
    expect(events[0]!.err).toContain("stream broke")
    expect(events[1]).toMatchObject({ kind: "stream", level: "info" })
  })
})
