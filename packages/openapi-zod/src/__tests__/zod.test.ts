import { describe, expect, test } from "bun:test"
import { zodConverter } from "../index.ts"

// Mock a Zod-like schema v3 style without pulling zod.
function makeObject(shape: Record<string, unknown>) {
  return {
    _def: { typeName: "ZodObject", shape: () => shape },
    parse: () => ({}),
  }
}

describe("@hyper/openapi-zod", () => {
  test("detects zod-shaped schemas via _def + parse", () => {
    const s = makeObject({
      name: { _def: { typeName: "ZodString" }, parse: () => "" },
    })
    expect(zodConverter.canHandle(s)).toBe(true)
    expect(zodConverter.canHandle({})).toBe(false)
    expect(zodConverter.canHandle("s")).toBe(false)
  })

  test("converts object with required + optional fields", () => {
    const s = makeObject({
      name: { _def: { typeName: "ZodString" }, parse: () => "" },
      nick: {
        _def: {
          typeName: "ZodOptional",
          innerType: { _def: { typeName: "ZodString" }, parse: () => "" },
        },
        parse: () => "",
      },
    })
    const js = zodConverter.toJsonSchema(s)
    expect(js.type).toBe("object")
    expect((js.properties as Record<string, { type: string }>).name.type).toBe("string")
    expect(js.required as string[]).toEqual(["name"])
  })

  test("handles enum/array/union/literal", () => {
    const enumSchema = {
      _def: { typeName: "ZodEnum", values: ["a", "b"] },
      parse: () => "a",
    }
    expect(zodConverter.toJsonSchema(enumSchema)).toEqual({ enum: ["a", "b"] })

    const arr = {
      _def: { typeName: "ZodArray", type: { _def: { typeName: "ZodNumber" }, parse: () => 0 } },
      parse: () => [],
    }
    expect(zodConverter.toJsonSchema(arr)).toEqual({ type: "array", items: { type: "number" } })
  })

  test("prefers Zod v4 Standard JSON Schema v1 when available and strips $schema", () => {
    const zodV4Like = {
      _def: { type: "object", shape: {} },
      parse: () => ({}),
      "~standard": {
        version: 1,
        vendor: "zod",
        jsonSchema: {
          input: ({ target }: { target: string }) => ({
            $schema: "https://json-schema.org/draft/2020-12/schema",
            type: "object",
            properties: { email: { type: "string", format: "email" } },
            required: ["email"],
            "x-target": target,
          }),
        },
      },
    }
    const js = zodConverter.toJsonSchema(zodV4Like)
    expect(js.$schema).toBeUndefined()
    expect(js.properties).toEqual({ email: { type: "string", format: "email" } })
    expect(js["x-target"]).toBe("draft-2020-12")
  })

  test("evaluates Zod v3 defaultValue thunks, omits defaulted fields from required, and detects Zod v4 mini", () => {
    const objWithDefault = {
      _def: {
        typeName: "ZodObject",
        shape: () => ({
          id: { _def: { typeName: "ZodString" }, parse: () => "" },
          role: {
            _def: {
              typeName: "ZodDefault",
              innerType: { _def: { typeName: "ZodString" }, parse: () => "" },
              defaultValue: () => "member",
            },
            parse: () => "member",
          },
        }),
      },
      parse: () => ({}),
    }
    expect(zodConverter.toJsonSchema(objWithDefault)).toEqual({
      type: "object",
      properties: {
        id: { type: "string" },
        role: { type: "string", default: "member" },
      },
      required: ["id"],
    })

    const zodMiniLike = {
      _zod: { def: { type: "number" } },
    }
    expect(zodConverter.canHandle(zodMiniLike)).toBe(true)
    expect(zodConverter.toJsonSchema(zodMiniLike)).toEqual({ type: "number" })
  })
})
