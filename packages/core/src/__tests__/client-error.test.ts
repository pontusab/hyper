import { expect, test } from "bun:test"
import {
  HyperError,
  isClientError,
  PrototypePollutionError,
  SchemaValidationError,
} from "../index.ts"

test("isClientError separates the caller's mistakes from the app's", () => {
  expect(isClientError(new HyperError({ status: 404, message: "no" }))).toBe(true)
  expect(isClientError(new SchemaValidationError([]))).toBe(true)
  expect(isClientError(new PrototypePollutionError("__proto__", []))).toBe(true)

  expect(isClientError(new HyperError({ status: 503, message: "down" }))).toBe(false)
  expect(isClientError(new HyperError({ message: "defaults to 500" }))).toBe(false)
  expect(isClientError(new Error("boom"))).toBe(false)
  expect(isClientError("thrown string")).toBe(false)
  expect(isClientError(undefined)).toBe(false)
})
