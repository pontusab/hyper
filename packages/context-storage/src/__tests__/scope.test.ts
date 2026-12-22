import { describe, expect, test } from "bun:test"
import { Hyper } from "@hyper/core"
import {
  type ContextStorageConfig,
  contextStorage,
  getRequest,
  getRequestId,
  getRequestStore,
  tryGetRequest,
} from "../index.ts"

const send = (config: ContextStorageConfig = {}, headers: HeadersInit = {}) =>
  new Hyper()
    .use(contextStorage(config))
    .get("/", () => ({ id: getRequestId() }))
    .fetch(new Request("http://local/", { headers }))
const id = async (res: Response) => ((await res.json()) as { id: string }).id

describe("contextStorage()", () => {
  test("many overlapping requests never see each other", async () => {
    const app = new Hyper().use(contextStorage()).get("/:n", async ({ ctx, params }) => {
      const before = getRequestId()
      await Bun.sleep(Math.random() * 5)
      await new Promise((r) => setImmediate(r))
      return {
        n: params.n,
        path: new URL(getRequest().url).pathname,
        same: before === getRequestId() && before === ctx.requestId,
        id: before,
      }
    })
    const all = await Promise.all(
      Array.from({ length: 50 }, async (_, i) =>
        (await app.fetch(new Request(`http://local/${i}`))).json(),
      ),
    )
    const rows = all as { n: string; path: string; same: boolean; id: string }[]
    expect(rows.every((r, i) => r.n === String(i) && r.path === `/${i}` && r.same)).toBe(true)
    expect(new Set(rows.map((r) => r.id)).size).toBe(50)
    expect(getRequestStore()).toBeUndefined()
    expect(tryGetRequest()).toBeUndefined()
    expect(() => getRequest()).toThrow(/outside of an active request/)
  })

  test("an incoming ID is used only when it's safe, short, and wanted", async () => {
    const header = (value: string) => ({ "x-request-id": value })
    expect(await id(await send({}, header("abc-1")))).toBe("abc-1")
    expect(await id(await send({}, header("a b")))).not.toBe("a b")
    expect(await id(await send({}, header("x".repeat(129))))).toHaveLength(36)
    expect(await id(await send({ maxIdLength: 3 }, header("abcd")))).toHaveLength(36)
    expect(await id(await send({ honorIncoming: false }, header("abc-1")))).not.toBe("abc-1")
  })

  test("header name, generator, and echo are configurable", async () => {
    const res = await send({ headerName: "X-Trace", generateId: () => "fixed" })
    expect(res.headers.get("x-trace")).toBe("fixed")
    expect(await id(res)).toBe("fixed")
    const silent = await send({ setResponseHeader: false })
    expect(silent.headers.get("x-request-id")).toBeNull()
  })
})
