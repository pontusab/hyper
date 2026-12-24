import { expect, test } from "bun:test"
import {
  HyperError,
  PrototypePollutionError,
  SchemaValidationError,
  errorWireStatus,
  getRequestId,
  isClientError,
  isSafeRequestId,
  resolveRequestId,
  setRequestId,
} from "../index.ts"

test("isClientError and errorWireStatus separate caller mistakes from server faults", () => {
  expect(isClientError(new HyperError({ status: 404, message: "no" }))).toBe(true)
  expect(isClientError(new SchemaValidationError([]))).toBe(true)
  expect(isClientError(new PrototypePollutionError("__proto__", []))).toBe(true)
  expect(isClientError(new Error("Request body exceeded maxRequestBodySize"))).toBe(true)
  expect(errorWireStatus(new Error("Request body exceeded maxRequestBodySize"))).toBe(413)
  expect(errorWireStatus(new SchemaValidationError([]))).toBe(400)

  expect(isClientError(new HyperError({ status: 503, message: "down" }))).toBe(false)
  expect(isClientError(new HyperError({ message: "defaults to 500" }))).toBe(false)
  expect(isClientError(new Error("boom"))).toBe(false)
  expect(isClientError("thrown string")).toBe(false)
  expect(isClientError(undefined)).toBe(false)
  expect(errorWireStatus(new Error("boom"))).toBe(500)
})

test("request-id helpers validate headers and store IDs without mutating ctx", () => {
  expect(isSafeRequestId("req_abc-123")).toBe(true)
  expect(isSafeRequestId("")).toBe(false)
  expect(isSafeRequestId("bad\r\nheader")).toBe(false)
  expect(isSafeRequestId('bad"quote')).toBe(false)
  expect(isSafeRequestId("x".repeat(129))).toBe(false)

  const ctx = {}
  setRequestId(ctx, "req-1")
  expect(getRequestId(ctx)).toBe("req-1")
  expect(Object.keys(ctx)).toEqual([])
  expect(getRequestId({ requestId: "req-2" })).toBe("req-2")

  const safeReq = new Request("http://local/", { headers: { "x-request-id": "req-good-1" } })
  expect(resolveRequestId(safeReq)).toBe("req-good-1")

  const badReq = new Request("http://local/", { headers: { "x-request-id": 'bad"quote value' } })
  const generated = resolveRequestId(badReq)
  expect(generated).not.toBe('bad"quote value')
  expect(isSafeRequestId(generated)).toBe(true)
})
