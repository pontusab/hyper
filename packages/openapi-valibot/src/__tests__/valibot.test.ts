import { describe, expect, test } from "bun:test"
import { valibotConverter } from "../index.ts"

describe("@hyper/openapi-valibot", () => {
  test("canHandle recognizes Valibot schema shapes", () => {
    expect(valibotConverter.canHandle({ kind: "schema", type: "string" })).toBe(true)
    expect(valibotConverter.canHandle({ kind: "action", type: "min_length" })).toBe(false)
    expect(valibotConverter.canHandle({ type: "string" })).toBe(false)
    expect(valibotConverter.canHandle(null)).toBe(false)
  })

  test("converts primitives, literals, enums, arrays, unions, and nested objects", () => {
    const schema = {
      kind: "schema",
      type: "object",
      entries: {
        id: { kind: "schema", type: "string" },
        count: { kind: "schema", type: "number" },
        active: { kind: "schema", type: "boolean" },
        role: { kind: "schema", type: "picklist", options: ["admin", "user"] },
        version: { kind: "schema", type: "literal", literal: 2 },
        tags: { kind: "schema", type: "array", item: { kind: "schema", type: "string" } },
        note: {
          kind: "schema",
          type: "optional",
          wrapped: { kind: "schema", type: "string" },
        },
        deletedAt: {
          kind: "schema",
          type: "nullable",
          wrapped: { kind: "schema", type: "string" },
        },
        ref: {
          kind: "schema",
          type: "union",
          options: [
            { kind: "schema", type: "string" },
            { kind: "schema", type: "number" },
          ],
        },
      },
    }

    expect(valibotConverter.toJsonSchema(schema)).toEqual({
      type: "object",
      properties: {
        id: { type: "string" },
        count: { type: "number" },
        active: { type: "boolean" },
        role: { enum: ["admin", "user"] },
        version: { const: 2 },
        tags: { type: "array", items: { type: "string" } },
        note: { type: "string" },
        deletedAt: { type: ["string", "null"] },
        ref: { anyOf: [{ type: "string" }, { type: "number" }] },
      },
      required: ["id", "count", "active", "role", "version", "tags", "deletedAt", "ref"],
    })
  })

  test("prefers Standard JSON Schema v1 when available", () => {
    const schema = {
      kind: "schema",
      type: "string",
      "~standard": {
        version: 1,
        vendor: "valibot",
        jsonSchema: {
          input: () => ({ type: "string", format: "email" }),
          output: () => ({ type: "string", format: "email" }),
        },
      },
    }
    expect(valibotConverter.toJsonSchema(schema)).toEqual({ type: "string", format: "email" })
  })
})
