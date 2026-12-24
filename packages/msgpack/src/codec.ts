/**
 * Minimal MessagePack encoder/decoder.
 *
 * Covers the subset Hyper traffic uses in practice:
 *   nil, bool, int, float, string, bin, array, map.
 *
 * Values encode as they would in JSON: `toJSON()` is used when present (so a `Date` is an
 * ISO string), and properties that are undefined or functions are left out.
 *
 * Not a drop-in for `@msgpack/msgpack` — no extensions, timestamps, or
 * BigInts. If your payload needs more than this, plug in the full codec
 * via `app({ encoders: { "application/msgpack": custom } })`.
 */

import { FORBIDDEN_JSON_KEYS } from "@hyper/core"

const MAX_DEPTH = 100

/** The input isn't valid MessagePack, or is built to exhaust memory or the stack. */
export class MsgpackDecodeError extends Error {
  constructor(message: string) {
    super(`msgpack: ${message}`)
    this.name = "MsgpackDecodeError"
  }
}

interface Cursor {
  i: number
  depth: number
}

interface WriteState {
  depth: number
  seen: Set<object>
}

let textEncoder: TextEncoder | undefined
let textDecoder: TextDecoder | undefined

function getTextEncoder(): TextEncoder {
  return (textEncoder ??= new TextEncoder())
}

function getTextDecoder(): TextDecoder {
  return (textDecoder ??= new TextDecoder())
}

class MsgPackWriter {
  buf: Uint8Array
  view: DataView
  pos = 0

  constructor(initialCapacity = 256) {
    this.buf = new Uint8Array(initialCapacity)
    this.view = new DataView(this.buf.buffer)
  }

  ensure(extra: number): void {
    const needed = this.pos + extra
    if (needed <= this.buf.length) return
    let nextCap = this.buf.length * 2
    while (nextCap < needed) nextCap *= 2
    const next = new Uint8Array(nextCap)
    next.set(this.buf.subarray(0, this.pos))
    this.buf = next
    this.view = new DataView(next.buffer)
  }

  u8(b: number): void {
    this.ensure(1)
    this.buf[this.pos++] = b
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.pos)
  }
}

export function encode(value: unknown): Uint8Array {
  const w = new MsgPackWriter(256)
  write(w, value, { depth: 0, seen: new Set() })
  return w.finish()
}

export function decode(bytes: Uint8Array): unknown {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const cursor: Cursor = { i: 0, depth: 0 }
  let value: unknown
  try {
    value = read(bytes, dv, cursor)
  } catch (e) {
    // DataView throws RangeError when a number runs past the end.
    if (e instanceof RangeError) throw new MsgpackDecodeError("input is truncated")
    throw e
  }
  if (cursor.i > bytes.length) throw new MsgpackDecodeError("input is truncated")
  return value
}

function write(w: MsgPackWriter, v: unknown, state: WriteState): void {
  const t = typeof v
  if (v === null || t === "undefined" || t === "function" || t === "symbol") {
    w.u8(0xc0)
    return
  }
  if (t === "boolean") {
    w.u8(v ? 0xc3 : 0xc2)
    return
  }
  if (t === "number") {
    const n = v as number
    if (Number.isInteger(n)) {
      writeInt(w, n)
    } else {
      writeFloat64(w, n)
    }
    return
  }
  if (t === "string") {
    writeStr(w, v as string)
    return
  }
  if (v instanceof Uint8Array) {
    writeBin(w, v)
    return
  }
  if (t === "object") {
    const obj = v as object
    if (state.seen.has(obj)) throw new TypeError("msgpack: circular reference")
    if (++state.depth > MAX_DEPTH) {
      state.depth--
      throw new RangeError(`msgpack: nested deeper than ${MAX_DEPTH} levels`)
    }
    state.seen.add(obj)
    try {
      if (Array.isArray(obj)) {
        writeArray(w, obj, state)
        return
      }
      const toJson = (obj as { toJSON?: unknown }).toJSON
      if (typeof toJson === "function") {
        write(w, toJson.call(obj), state)
        return
      }
      writeMap(w, obj as Record<string, unknown>, state)
      return
    } finally {
      state.seen.delete(obj)
      state.depth--
    }
  }
  throw new Error(`msgpack: unsupported type: ${t}`)
}

function writeInt(w: MsgPackWriter, n: number): void {
  if (n >= 0 && n <= 0x7f) {
    w.u8(n)
  } else if (n < 0 && n >= -0x20) {
    w.u8(n & 0xff)
  } else if (n >= 0 && n <= 0xff) {
    w.ensure(2)
    w.buf[w.pos++] = 0xcc
    w.buf[w.pos++] = n
  } else if (n >= 0 && n <= 0xffff) {
    w.ensure(3)
    w.buf[w.pos++] = 0xcd
    w.buf[w.pos++] = (n >> 8) & 0xff
    w.buf[w.pos++] = n & 0xff
  } else if (n >= 0 && n <= 0xffffffff) {
    w.ensure(5)
    w.buf[w.pos++] = 0xce
    w.view.setUint32(w.pos, n, false)
    w.pos += 4
  } else if (n >= -0x80 && n <= 0x7f) {
    w.ensure(2)
    w.buf[w.pos++] = 0xd0
    w.buf[w.pos++] = n & 0xff
  } else if (n >= -0x8000 && n <= 0x7fff) {
    w.ensure(3)
    w.buf[w.pos++] = 0xd1
    w.buf[w.pos++] = (n >> 8) & 0xff
    w.buf[w.pos++] = n & 0xff
  } else if (n >= -0x80000000 && n <= 0x7fffffff) {
    w.ensure(5)
    w.buf[w.pos++] = 0xd2
    w.view.setInt32(w.pos, n, false)
    w.pos += 4
  } else {
    // Fallback: encode as float64 — preserves precision up to 2^53.
    writeFloat64(w, n)
  }
}

function writeFloat64(w: MsgPackWriter, n: number): void {
  w.ensure(9)
  w.buf[w.pos++] = 0xcb
  w.view.setFloat64(w.pos, n, false)
  w.pos += 8
}

function writeStr(w: MsgPackWriter, s: string): void {
  const sLen = s.length
  // Fast ASCII path: avoid TextEncoder allocation for short/common ASCII strings.
  if (sLen <= 31) {
    w.ensure(1 + sLen)
    const start = w.pos
    let ascii = true
    const buf = w.buf
    for (let i = 0; i < sLen; i++) {
      const code = s.charCodeAt(i)
      if (code >= 0x80) {
        ascii = false
        break
      }
      buf[start + 1 + i] = code
    }
    if (ascii) {
      buf[start] = 0xa0 | sLen
      w.pos = start + 1 + sLen
      return
    }
  }
  const bytes = getTextEncoder().encode(s)
  const n = bytes.length
  if (n <= 31) {
    w.ensure(1 + n)
    w.buf[w.pos++] = 0xa0 | n
  } else if (n <= 0xff) {
    w.ensure(2 + n)
    w.buf[w.pos++] = 0xd9
    w.buf[w.pos++] = n
  } else if (n <= 0xffff) {
    w.ensure(3 + n)
    w.buf[w.pos++] = 0xda
    w.buf[w.pos++] = (n >> 8) & 0xff
    w.buf[w.pos++] = n & 0xff
  } else {
    w.ensure(5 + n)
    w.buf[w.pos++] = 0xdb
    w.view.setUint32(w.pos, n, false)
    w.pos += 4
  }
  w.buf.set(bytes, w.pos)
  w.pos += n
}

function writeBin(w: MsgPackWriter, b: Uint8Array): void {
  const n = b.length
  if (n <= 0xff) {
    w.ensure(2 + n)
    w.buf[w.pos++] = 0xc4
    w.buf[w.pos++] = n
  } else if (n <= 0xffff) {
    w.ensure(3 + n)
    w.buf[w.pos++] = 0xc5
    w.buf[w.pos++] = (n >> 8) & 0xff
    w.buf[w.pos++] = n & 0xff
  } else {
    w.ensure(5 + n)
    w.buf[w.pos++] = 0xc6
    w.view.setUint32(w.pos, n, false)
    w.pos += 4
  }
  w.buf.set(b, w.pos)
  w.pos += n
}

function writeArray(w: MsgPackWriter, arr: readonly unknown[], state: WriteState): void {
  const n = arr.length
  if (n <= 15) {
    w.u8(0x90 | n)
  } else if (n <= 0xffff) {
    w.ensure(3)
    w.buf[w.pos++] = 0xdc
    w.buf[w.pos++] = (n >> 8) & 0xff
    w.buf[w.pos++] = n & 0xff
  } else {
    w.ensure(5)
    w.buf[w.pos++] = 0xdd
    w.view.setUint32(w.pos, n, false)
    w.pos += 4
  }
  for (let i = 0; i < n; i++) write(w, arr[i], state)
}

function writeMap(w: MsgPackWriter, o: Record<string, unknown>, state: WriteState): void {
  const keys = Object.keys(o).filter((k) => {
    const t = typeof o[k]
    return t !== "undefined" && t !== "function" && t !== "symbol"
  })
  const n = keys.length
  if (n <= 15) {
    w.u8(0x80 | n)
  } else if (n <= 0xffff) {
    w.ensure(3)
    w.buf[w.pos++] = 0xde
    w.buf[w.pos++] = (n >> 8) & 0xff
    w.buf[w.pos++] = n & 0xff
  } else {
    w.ensure(5)
    w.buf[w.pos++] = 0xdf
    w.view.setUint32(w.pos, n, false)
    w.pos += 4
  }
  for (let i = 0; i < n; i++) {
    const k = keys[i]!
    writeStr(w, k)
    write(w, o[k], state)
  }
}

function requireBytes(bytes: Uint8Array, c: Cursor, n: number): void {
  if (n < 0 || n > bytes.length - c.i) throw new MsgpackDecodeError("input is truncated")
}

function read(bytes: Uint8Array, dv: DataView, c: Cursor): unknown {
  if (c.i >= bytes.length) throw new MsgpackDecodeError("input is truncated")
  const b = bytes[c.i++]!
  if (b <= 0x7f) return b
  if (b >= 0xe0) return b - 0x100
  if (b >= 0xa0 && b <= 0xbf) return readStr(bytes, c, b & 0x1f)
  if (b >= 0x80 && b <= 0x8f) return readMap(bytes, dv, c, b & 0x0f)
  if (b >= 0x90 && b <= 0x9f) return readArr(bytes, dv, c, b & 0x0f)
  if (b === 0xc0) return null
  if (b === 0xc2) return false
  if (b === 0xc3) return true
  if (b === 0xcc) {
    requireBytes(bytes, c, 1)
    return bytes[c.i++]!
  }
  if (b === 0xcd) {
    requireBytes(bytes, c, 2)
    const v = (bytes[c.i]! << 8) | bytes[c.i + 1]!
    c.i += 2
    return v
  }
  if (b === 0xce) {
    requireBytes(bytes, c, 4)
    const v = dv.getUint32(c.i, false)
    c.i += 4
    return v
  }
  if (b === 0xd0) {
    requireBytes(bytes, c, 1)
    const v = bytes[c.i++]!
    return v > 0x7f ? v - 0x100 : v
  }
  if (b === 0xd1) {
    requireBytes(bytes, c, 2)
    const v = (bytes[c.i]! << 8) | bytes[c.i + 1]!
    c.i += 2
    return v > 0x7fff ? v - 0x10000 : v
  }
  if (b === 0xd2) {
    requireBytes(bytes, c, 4)
    const v = dv.getInt32(c.i, false)
    c.i += 4
    return v
  }
  if (b === 0xcf || b === 0xd3) {
    requireBytes(bytes, c, 8)
    const v = Number(b === 0xcf ? dv.getBigUint64(c.i, false) : dv.getBigInt64(c.i, false))
    // Rounding an ID to a nearby one would be worse than refusing it.
    if (!Number.isSafeInteger(v)) {
      throw new MsgpackDecodeError("integer is too big, send it as a string")
    }
    c.i += 8
    return v
  }
  if (b === 0xca) {
    requireBytes(bytes, c, 4)
    const v = dv.getFloat32(c.i, false)
    c.i += 4
    return v
  }
  if (b === 0xcb) {
    requireBytes(bytes, c, 8)
    const v = dv.getFloat64(c.i, false)
    c.i += 8
    return v
  }
  if (b === 0xd9) {
    requireBytes(bytes, c, 1)
    return readStr(bytes, c, bytes[c.i++]!)
  }
  if (b === 0xda) {
    requireBytes(bytes, c, 2)
    const n = (bytes[c.i]! << 8) | bytes[c.i + 1]!
    c.i += 2
    return readStr(bytes, c, n)
  }
  if (b === 0xdb) {
    requireBytes(bytes, c, 4)
    const n = dv.getUint32(c.i, false)
    c.i += 4
    return readStr(bytes, c, n)
  }
  if (b === 0xc4) {
    requireBytes(bytes, c, 1)
    return readBin(bytes, c, bytes[c.i++]!)
  }
  if (b === 0xc5) {
    requireBytes(bytes, c, 2)
    const n = (bytes[c.i]! << 8) | bytes[c.i + 1]!
    c.i += 2
    return readBin(bytes, c, n)
  }
  if (b === 0xc6) {
    requireBytes(bytes, c, 4)
    const n = dv.getUint32(c.i, false)
    c.i += 4
    return readBin(bytes, c, n)
  }
  if (b === 0xdc) {
    requireBytes(bytes, c, 2)
    const n = (bytes[c.i]! << 8) | bytes[c.i + 1]!
    c.i += 2
    return readArr(bytes, dv, c, n)
  }
  if (b === 0xdd) {
    requireBytes(bytes, c, 4)
    const n = dv.getUint32(c.i, false)
    c.i += 4
    return readArr(bytes, dv, c, n)
  }
  if (b === 0xde) {
    requireBytes(bytes, c, 2)
    const n = (bytes[c.i]! << 8) | bytes[c.i + 1]!
    c.i += 2
    return readMap(bytes, dv, c, n)
  }
  if (b === 0xdf) {
    requireBytes(bytes, c, 4)
    const n = dv.getUint32(c.i, false)
    c.i += 4
    return readMap(bytes, dv, c, n)
  }
  throw new MsgpackDecodeError(`unexpected byte 0x${b.toString(16)}`)
}

function readStr(bytes: Uint8Array, c: Cursor, n: number): string {
  requireBytes(bytes, c, n)
  const start = c.i
  c.i = start + n
  return getTextDecoder().decode(bytes.subarray(start, start + n))
}
function readBin(bytes: Uint8Array, c: Cursor, n: number): Uint8Array {
  requireBytes(bytes, c, n)
  const v = bytes.slice(c.i, c.i + n)
  c.i += n
  return v
}
/** Every item takes at least one byte, so check the declared count before allocating for it. */
function enter(bytes: Uint8Array, c: Cursor, items: number): void {
  if (items > bytes.length - c.i) throw new MsgpackDecodeError("input is truncated")
  if (++c.depth > MAX_DEPTH) throw new MsgpackDecodeError(`nested deeper than ${MAX_DEPTH} levels`)
}

function readArr(bytes: Uint8Array, dv: DataView, c: Cursor, n: number): unknown[] {
  enter(bytes, c, n)
  const out = new Array<unknown>(n)
  for (let i = 0; i < n; i++) out[i] = read(bytes, dv, c)
  c.depth--
  return out
}
function readMap(bytes: Uint8Array, dv: DataView, c: Cursor, n: number): Record<string, unknown> {
  enter(bytes, c, n * 2)
  const out: Record<string, unknown> = {}
  for (let i = 0; i < n; i++) {
    const rawKey = read(bytes, dv, c)
    const kt = typeof rawKey
    if (kt !== "string" && kt !== "number" && kt !== "boolean") {
      throw new MsgpackDecodeError(`invalid map key type: ${rawKey === null ? "null" : kt}`)
    }
    const k = String(rawKey)
    if (FORBIDDEN_JSON_KEYS.includes(k)) throw new MsgpackDecodeError(`forbidden key "${k}"`)
    out[k] = read(bytes, dv, c)
  }
  c.depth--
  return out
}
