import { expect, test } from "bun:test"
import { wrapDrizzle } from "../drizzle.ts"

class FakeDb {
  readonly rows = [1, 2]
  select(): readonly number[] {
    return this.rows
  }
  async run(q: unknown): Promise<unknown> {
    return q
  }
}

test("wrapDrizzle keeps class methods and still times run()", async () => {
  const fields: Record<string, unknown>[] = []
  const child = {
    set(f: Record<string, unknown>) {
      fields.push(f)
      return child
    },
    finish() {},
  }
  const db = wrapDrizzle(new FakeDb(), () => ({ child: () => child }) as never)

  expect(db.select()).toEqual([1, 2])
  expect(await db.run("SELECT 1")).toBe("SELECT 1")
  expect(fields).toEqual([{ method: "run", took_ms: expect.any(Number) }])
})
