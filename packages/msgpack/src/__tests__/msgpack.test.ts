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
      [0xd9], // truncated str8 length byte
      [0xd9, 0x05, 0x61], // truncated str8 payload
      [0xc4], // truncated bin8 length byte
      [0xc4, 0x05, 0x01], // truncated bin8 payload
      [0xcc], // truncated uint8
      [0x81, 0x80, 0x01], // non-primitive (map) map key
      [0x81, 0x90, 0x01], // non-primitive (array) map key
      [0x81, 0xc0, 0x01], // null map key
      [0x81, 0xa9, ...Buffer.from("__proto__"), 0x80],
    ]
    for (const bytes of hostile) {
      expect(() => decode(new Uint8Array(bytes))).toThrow(/msgpack/)
    }
  })

  test("encode rejects circular references and excessive nesting depth", () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    expect(() => encode(cyclic)).toThrow(/circular/)

    let deep: Record<string, unknown> = {}
    const root = deep
    for (let i = 0; i < 150; i++) {
      const next: Record<string, unknown> = {}
      deep.next = next
      deep = next
    }
    expect(() => encode(root)).toThrow(/nested deeper/)

    // Shared non-cyclic references still encode cleanly.
    const shared = { a: 1 }
    expect(decode(encode([shared, shared]))).toEqual([shared, shared])
  })
})
