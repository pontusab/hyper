/**
 * Structured client-safe errors (`HyperError`).
 *
 * Only `HyperError` messages cross the HTTP boundary; unknown errors are scrubbed
 * to a generic 500 with the original value preserved on `cause` for server logs.
 */

export interface HyperErrorInit {
  /** HTTP status code. Default: 500. */
  readonly status?: number
  /** Short machine-readable error code (e.g. `"email_exists"`). */
  readonly code?: string
  /** Client-safe summary message. */
  readonly message: string
  /** Explanation of why the error happened (must not include internal secrets). */
  readonly why?: string
  /** Actionable recovery hint for humans and agents. */
  readonly fix?: string
  /** Documentation or recovery links. */
  readonly links?: readonly string[]
  /** Structured error metadata (redacted in logs if matching secret paths). */
  readonly details?: Record<string, unknown>
  /** Underlying cause kept in server logs and omitted from wire payloads. */
  readonly cause?: unknown
}

export class HyperError extends Error {
  readonly status: number
  readonly code?: string
  readonly why?: string
  readonly fix?: string
  readonly links?: readonly string[]
  readonly details?: Record<string, unknown>

  constructor(init: HyperErrorInit) {
    super(init.message, { cause: init.cause })
    this.name = "HyperError"
    this.status = init.status ?? 500
    if (init.code !== undefined) this.code = init.code
    if (init.why !== undefined) this.why = init.why
    if (init.fix !== undefined) this.fix = init.fix
    if (init.links !== undefined) this.links = init.links
    if (init.details !== undefined) this.details = init.details
  }

  /** Serialize to the client-safe wire payload. */
  toJSON(): Record<string, unknown> {
    const error: Record<string, unknown> = {
      status: this.status,
      message: this.message,
    }
    if (this.code) error.code = this.code
    if (this.why) error.why = this.why
    if (this.fix) error.fix = this.fix
    if (this.links) error.links = this.links
    if (this.details) error.details = this.details
    return { error }
  }
}

/** Construct a client-safe `HyperError`. */
export function createError(init: HyperErrorInit): HyperError {
  return new HyperError(init)
}

/**
 * Convert an unknown thrown value into a client-safe `HyperError`.
 * Original messages stay on `cause` so SQL, file paths, or credentials never leak.
 */
export function asHyperError(e: unknown): HyperError {
  if (e instanceof HyperError) return e
  return new HyperError({
    status: 500,
    code: "internal_error",
    message: "Internal Server Error",
    fix: "Check the server logs for the original error.",
    cause: e,
  })
}
