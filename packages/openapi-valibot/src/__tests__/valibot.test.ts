import { describe, expect, test } from "bun:test"
import * as v from "valibot"
import { valibotConverter } from "../index.ts"

const json = (schema: unknown) => valibotConverter.toJsonSchema(schema)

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

describe("real Valibot schemas", () => {
  test("string and array limits, formats, and patterns", () => {
    expect(json(v.pipe(v.string(), v.trim(), v.minLength(2), v.maxLength(9)))).toEqual({
      type: "string",
      minLength: 2,
      maxLength: 9,
    })
    expect(json(v.pipe(v.array(v.string()), v.nonEmpty(), v.maxLength(3)))).toEqual({
      type: "array",
      items: { type: "string" },
      minItems: 1,
      maxItems: 3,
    })
    expect(json(v.pipe(v.string(), v.email()))).toEqual({ type: "string", format: "email" })
    expect(json(v.pipe(v.string(), v.url()))).toEqual({ type: "string", format: "uri" })
    expect(json(v.pipe(v.string(), v.isoTimestamp()))).toEqual({
      type: "string",
      format: "date-time",
    })
    expect(json(v.pipe(v.string(), v.regex(/^a+$/)))).toEqual({ type: "string", pattern: "^a+$" })
    expect(json(v.pipe(v.string(), v.regex(/^a+$/i)))).toEqual({ type: "string" })
  })

  test("number limits, and coercion from unknown", () => {
    const limits = { type: "integer", minimum: 1, maximum: 100 }
    expect(json(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(100)))).toEqual(limits)
    expect(
      json(v.pipe(v.unknown(), v.toNumber(), v.integer(), v.minValue(1), v.maxValue(100))),
    ).toEqual(limits)
    expect(json(v.pipe(v.number(), v.gtValue(0), v.ltValue(5), v.multipleOf(2)))).toEqual({
      type: "number",
      exclusiveMinimum: 0,
      exclusiveMaximum: 5,
      multipleOf: 2,
    })
  })

  test("checks after a transform describe the output, so they are left out", () => {
    const schema = v.pipe(
      v.string(),
      v.minLength(1),
      v.transform((s) => s.length),
      v.maxValue(5),
      v.description("d"),
    )
    expect(json(schema)).toEqual({ type: "string", minLength: 1, description: "d" })
  })

  test("nested pipes keep their constraints", () => {
    const id = v.pipe(v.string(), v.minLength(1))
    expect(json(v.pipe(id, v.title("ID"), v.description("An id"), v.examples(["a"])))).toEqual({
      type: "string",
      minLength: 1,
      title: "ID",
      description: "An id",
      examples: ["a"],
    })
  })

  test("defaults and required keys", () => {
    const schema = v.object({
      a: v.optional(v.number(), 20),
      b: v.optional(v.string(), () => "computed"),
      c: v.nullish(v.string()),
      d: v.string(),
    })
    expect(json(schema)).toEqual({
      type: "object",
      properties: {
        a: { type: "number", default: 20 },
        b: { type: "string" },
        c: { type: ["string", "null"] },
        d: { type: "string" },
      },
      required: ["d"],
    })
  })

  test("nullable enums accept null", () => {
    expect(json(v.nullable(v.picklist(["a", "b"]), null))).toEqual({
      anyOf: [{ enum: ["a", "b"] }, { type: "null" }],
      default: null,
    })
    expect(json(v.nonNullable(v.nullable(v.string())))).toEqual({ type: "string" })
  })

  test("strict and open objects, records, tuples, variants, and intersections", () => {
    expect(json(v.strictObject({ a: v.string() }))).toEqual({
      type: "object",
      properties: { a: { type: "string" } },
      required: ["a"],
      additionalProperties: false,
    })
    expect(json(v.objectWithRest({}, v.number()))).toEqual({
      type: "object",
      properties: {},
      additionalProperties: { type: "number" },
    })
    expect(json(v.record(v.string(), v.number()))).toEqual({
      type: "object",
      additionalProperties: { type: "number" },
    })
    expect(json(v.tuple([v.string(), v.number()]))).toEqual({
      type: "array",
      prefixItems: [{ type: "string" }, { type: "number" }],
      minItems: 2,
    })
    const cat = v.object({ kind: v.literal("cat") })
    const dog = v.object({ kind: v.literal("dog") })
    const [catJson, dogJson] = [json(cat), json(dog)]
    expect(json(v.variant("kind", [cat, dog]))).toEqual({ anyOf: [catJson, dogJson] })
    expect(json(v.intersect([cat, dog]))).toEqual({ allOf: [catJson, dogJson] })
  })

  test("ignores inherited Object.prototype property names in pipe lookup tables", () => {
    const schema = {
      kind: "schema",
      type: "string",
      pipe: [
        { kind: "schema", type: "string" },
        { kind: "validation", type: "toString" },
        { kind: "transformation", type: "constructor" },
        { kind: "validation", type: "min_length", requirement: 5 },
      ],
    }
    expect(json(schema)).toEqual({ type: "string" })
  })

  test("converts v.file(), v.blob(), and v.instance(File) to binary JSON Schema", () => {
    const expected = { type: "string", format: "binary", contentEncoding: "binary" }
    expect(json(v.file())).toEqual(expected)
    expect(json(v.blob())).toEqual(expected)
    expect(json(v.instance(File))).toEqual(expected)
    expect(json(v.instance(Blob))).toEqual(expected)
  })
})
