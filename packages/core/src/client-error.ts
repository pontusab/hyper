/**
 * Telling the caller's mistakes from the app's.
 */

import { HyperError } from "./error.ts"
import { PrototypePollutionError } from "./security.ts"
import { SchemaValidationError } from "./standard-schema.ts"

/**
 * Whether an error is the caller's mistake, such as a `404` or failed validation, and not
 * a fault in the app. Error reporters skip these: anyone could fill your quota with them.
 */
export function isClientError(error: unknown): boolean {
  if (error instanceof HyperError) return error.status < 500
  return error instanceof SchemaValidationError || error instanceof PrototypePollutionError
}
