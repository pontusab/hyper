/**
 * Distinguishes caller mistakes (4xx, schema/proto/body-limit rejections) from server faults.
 */

import { SchemaValidationError } from "../schema/standard.ts"
import { PrototypePollutionError } from "./defaults.ts"
import { HyperError } from "./error.ts"

const BUN_BODY_LIMIT_MESSAGE = "Request body exceeded maxRequestBodySize"

/** Map a thrown error to its HTTP status when it is a recognized Hyper / Bun client error. */
export function errorWireStatus(error: unknown): number {
  if (error instanceof HyperError) return error.status
  if (error instanceof SchemaValidationError || error instanceof PrototypePollutionError) return 400
  if (error instanceof Error && error.message === BUN_BODY_LIMIT_MESSAGE) return 413
  return 500
}

/** True when `error` represents a client mistake that error trackers should ignore. */
export function isClientError(error: unknown): boolean {
  const status = errorWireStatus(error)
  return status >= 400 && status < 500
}
