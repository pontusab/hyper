import { describe, expect, test } from "bun:test"
import { Hyper, type StandardSchemaV1 } from "@hyper/core"
import { generate } from "../index.ts"

const schema = (
  accepts: (value: unknown) => boolean | Promise<boolean>,
): StandardSchemaV1<unknown, unknown> => ({
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => {
      const done = (valid: boolean) => (valid ? { value } : { issues: [{ message: "no" }] })
      const valid = accepts(value)
      return typeof valid === "boolean" ? done(valid) : valid.then(done)
    },
  },
})

describe("path parameters", () => {
  test("always have a schema, which OpenAPI requires", () => {
    const app = new Hyper()
      .get("/items/:id/parts/:part", () => "ok")
      .get("/typed/:id", { params: schema(() => true) }, () => "ok")
      .build()
    const doc = generate(app)
    expect(doc.paths["/items/{id}/parts/{part}"]!.get!.parameters).toEqual([
      { name: "id", in: "path", required: true, schema: { type: "string" } },
      { name: "part", in: "path", required: true, schema: { type: "string" } },
    ])
    expect(doc.paths["/typed/{id}"]!.get!.parameters![0]!.schema).toEqual({ type: "string" })
  })
})

describe("request bodies", () => {
  const required = (body: StandardSchemaV1<unknown, unknown>) => {
    const doc = generate(new Hyper().post("/", { body }, () => "ok").build())
    return doc.paths["/"]!.post!.requestBody!.required
  }

  test("are required unless validation accepts none", () => {
    expect(required(schema((v) => v !== undefined))).toBe(true)
    expect(required(schema(() => true))).toBeUndefined()
    expect(required(schema(async () => true))).toBe(true)
    const throws = () => {
      throw new Error("can't read undefined")
    }
    expect(required(schema(throws))).toBe(true)
  })
})
