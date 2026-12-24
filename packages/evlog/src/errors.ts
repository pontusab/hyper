/**
 * Bridges `EvlogError` instances to `HyperError` wire responses without exposing `internal` data.
 */

import { HyperError } from "@hyper/core"
import type { EvlogError } from "evlog"

export function evlogErrorToHyperError(err: EvlogError): HyperError {
  let details: Record<string, unknown> | undefined
  if (err.data !== undefined) {
    // `EvlogError.data` merges `{ code, why, fix, link, ...custom }` — strip
    // fields HyperError already projects at the top level of the error payload.
    for (const [k, v] of Object.entries(err.data)) {
      if (k === "code" || k === "why" || k === "fix" || k === "link") continue
      details ??= {}
      details[k] = v
    }
  }
  return new HyperError({
    status: err.status,
    ...(err.code !== undefined && { code: err.code }),
    message: err.message,
    ...(err.why !== undefined && { why: err.why }),
    ...(err.fix !== undefined && { fix: err.fix }),
    ...(err.link !== undefined && { links: [err.link] }),
    ...(details !== undefined && { details }),
    cause: err,
  })
}
