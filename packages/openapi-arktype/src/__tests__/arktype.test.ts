import { describe, expect, test } from "bun:test"
import { arktypeConverter } from "../index.ts"

describe("@hyper/openapi-arktype", () => {
  test("canHandle recognizes ArkType-shaped objects and functions", () => {
    const fnType = Object.assign(() => ({}), {
      toJsonSchema: () => ({ type: "string" }),
      definition: "string",
    })
    const objType = {
      toJsonSchema: () => ({ type: "number" }),
      infer: 0,
    }
    expect(arktypeConverter.canHandle(fnType)).toBe(true)
    expect(arktypeConverter.canHandle(objType)).toBe(true)
    expect(arktypeConverter.canHandle(null)).toBe(false)
    expect(arktypeConverter.canHandle({ type: "string" })).toBe(false)
    expect(arktypeConverter.canHandle({ toJsonSchema: () => ({}) })).toBe(false)
  })

  test("converts via .toJsonSchema() and strips $schema dialect", () => {
    const schema = {
      infer: { name: "" },
      toJsonSchema: () => ({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { name: { type: "string" } },
        required: ["name"],
      }),
    }
    expect(arktypeConverter.toJsonSchema(schema)).toEqual({
      type: "object",
      properties: { name: { type: "string" } },
      required: ["name"],
    })
  })

  test("prefers Standard JSON Schema v1 when available", () => {
    const schema = {
      definition: "string",
      toJsonSchema: () => ({ type: "object" }),
      "~standard": {
        version: 1,
        vendor: "arktype",
        jsonSchema: {
          input: () => ({ type: "string", minLength: 2 }),
          output: () => ({ type: "string", minLength: 2 }),
        },
      },
    }
    expect(arktypeConverter.toJsonSchema(schema)).toEqual({ type: "string", minLength: 2 })
  })

  test("falls back to { type: 'object' } if .toJsonSchema() throws", () => {
    const broken = {
      definition: "unknown",
      toJsonSchema: () => {
        throw new Error("unsupported morph")
      },
    }
    expect(arktypeConverter.toJsonSchema(broken)).toEqual({ type: "object" })
  })
})
