import { describe, expect, test } from "bun:test"
import { decode, encode } from "../codec.ts"

describe("@hyper/msgpack codec", () => {
  test("roundtrips primitives", () => {
    for (const v of [
      null,
      true,
      false,
      0,
      1,
      -1,
      127,
      -32,
      255,
      -128,
      12345,
      -12345,
      1_000_000,
      3.14,
    ]) {
      expect(decode(encode(v))).toEqual(v)
    }
  })

  test("roundtrips strings", () => {
    for (const s of ["", "a", "hello world", "こんにちは", "x".repeat(200)]) {
      expect(decode(encode(s))).toBe(s)
    }
  })

  test("roundtrips arrays + maps", () => {
    const value = {
      id: 42,
      name: "ada",
      tags: ["rust", "bun"],
      nested: { x: 1, y: [true, false, null] },
    }
    expect(decode(encode(value))).toEqual(value)
  })
})

describe("@hyper/msgpack rejects hostile input", () => {
  test("lengths beyond the input, deep nesting, truncation, and prototype keys", () => {
    const hostile = [
      [0xdd, 0xff, 0xff, 0xff, 0xff], // array of 4 billion
      [0xdf, 0xff, 0xff, 0xff, 0xff], // map of 4 billion
      [0xc6, 0xff, 0xff, 0xff, 0xff], // 4 GB binary
      Array.from({ length: 50_000 }, () => 0x91), // nested arrays
      [0xcd], // truncated uint16
      [0x81, 0xa9, ...Buffer.from("__proto__"), 0x80],
    ]
    for (const bytes of hostile) {
      expect(() => decode(new Uint8Array(bytes))).toThrow(/msgpack/)
    }
  })
})
