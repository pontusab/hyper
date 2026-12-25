/**
 * Typed Effect error → HTTP response mapping.
 *
 * Bridges Effect's typed error channel (`Effect<A, E, R>`) to Hyper's
 * structured `HyperError` (`status`, `code`, `message`, `why`, `fix`, `details`)
 * and `Response` return helpers.
 */

import {
  HyperError,
  type HyperErrorInit,
  type InternalHandlerCtx,
  asHyperError,
  errorResponse,
} from "@hyper/core"
import { Cause, Data, Effect, Option, Result, Schema } from "effect"

/** Brand symbol attached to Effect errors that carry native HTTP metadata. */
export const HTTP_ERROR_BRAND: unique symbol = Symbol.for("@hyper/effect/HttpError")

/** Fields accepted by `HttpError` and `TaggedHttpError`. */
export interface HttpErrorFields {
  readonly status: number
  readonly code?: string | undefined
  readonly message: string
  readonly why?: string | undefined
  readonly fix?: string | undefined
  readonly links?: readonly string[] | undefined
  readonly details?: Record<string, unknown> | undefined
  readonly cause?: unknown
}

/**
 * Effect-native typed HTTP error.
 *
 * Works seamlessly with `Effect.fail(new HttpError(...))`,
 * `Effect.catchTag("HttpError", ...)`, and `yield* Effect.fail(httpError(...))`
 * while automatically projecting to a Hyper wire error at the HTTP boundary.
 */
export interface HttpError extends Error {
  readonly [HTTP_ERROR_BRAND]: true
  readonly _tag: "HttpError"
  readonly status: number
  readonly code?: string
  readonly why?: string
  readonly fix?: string
  readonly links?: readonly string[]
  readonly details?: Record<string, unknown>
  asEffect(): Effect.Effect<never, HttpError>
  [Symbol.iterator](): Effect.EffectIterator<Effect.Effect<never, HttpError>>
  toHyperError(): HyperError
}

export interface HttpErrorConstructor {
  new (fields: HttpErrorFields): HttpError
  readonly prototype: HttpError
}

export const HttpError: HttpErrorConstructor = class HttpError extends Error implements HttpError {
  readonly [HTTP_ERROR_BRAND] = true as const
  readonly _tag = "HttpError" as const
  readonly status: number
  readonly code?: string
  readonly why?: string
  readonly fix?: string
  readonly links?: readonly string[]
  readonly details?: Record<string, unknown>

  constructor(fields: HttpErrorFields) {
    super(fields.message, fields.cause !== undefined ? { cause: fields.cause } : undefined)
    this.name = "HttpError"
    this.status = fields.status
    if (fields.code !== undefined) this.code = fields.code
    if (fields.why !== undefined) this.why = fields.why
    if (fields.fix !== undefined) this.fix = fields.fix
    if (fields.links !== undefined) this.links = fields.links
    if (fields.details !== undefined) this.details = fields.details
  }

  asEffect(): Effect.Effect<never, HttpError> {
    return Effect.fail(this)
  }

  [Symbol.iterator](): Effect.EffectIterator<Effect.Effect<never, HttpError>> {
    return Effect.fail(this)[Symbol.iterator]()
  }

  toHyperError(): HyperError {
    return toHyperErrorFromInit(this)
  }
}

/**
 * Convenience constructor for `HttpError`.
 */
export function httpError(fields: HttpErrorFields): HttpError {
  return new HttpError(fields)
}

/** Defaults provided when defining a custom `TaggedHttpError` subclass. */
export interface TaggedHttpErrorDefaults {
  readonly status: number
  readonly code?: string | undefined
  readonly message?: string | ((fields: Record<string, unknown>) => string) | undefined
  readonly why?: string | undefined
  readonly fix?: string | undefined
  readonly links?: readonly string[] | undefined
}

/** Shape produced by `TaggedHttpError(...)` subclasses. */
export interface TaggedHttpErrorInstance<Tag extends string> {
  readonly _tag: Tag
  readonly [HTTP_ERROR_BRAND]: true
  readonly status: number
  readonly code?: string | undefined
  readonly message: string
  readonly why?: string | undefined
  readonly fix?: string | undefined
  readonly links?: readonly string[] | undefined
  readonly details?: Record<string, unknown> | undefined
  [Symbol.iterator](): Effect.EffectIterator<Effect.Effect<never, this>>
  toHyperError(): HyperError
}

/**
 * Define a domain `Data.TaggedError` class that also carries native HTTP
 * projection metadata (`status`, `code`, `why`, `fix`).
 *
 *   class UserNotFound extends TaggedHttpError("UserNotFound", {
 *     status: 404,
 *     code: "user_not_found",
 *     why: "No user record exists with that identifier.",
 *     fix: "Verify the user id and try again.",
 *   })<{ readonly id: string }> {}
 *
 * Works with `Effect.catchTag("UserNotFound", ...)` in business logic AND
 * automatically maps to HTTP 404 when unhandled at the route boundary.
 */
export function TaggedHttpError<const Tag extends string>(
  tag: Tag,
  defaults: TaggedHttpErrorDefaults,
): new <A extends Record<string, unknown> = Record<string, never>>(
  args: keyof A extends never ? void | Record<string, never> : A,
) => Error & Readonly<A> & TaggedHttpErrorInstance<Tag> {
  const Base = Data.TaggedError(tag) as unknown as new (
    args?: Record<string, unknown>,
  ) => Error & Record<string, unknown> & { readonly _tag: Tag }

  const defaultCode = defaults.code ?? toSnakeCase(tag)

  class CustomTaggedHttpError extends Base {
    readonly [HTTP_ERROR_BRAND] = true as const
    readonly status: number
    readonly code?: string
    readonly why?: string
    readonly fix?: string
    readonly links?: readonly string[]
    readonly details?: Record<string, unknown>

    constructor(args?: Record<string, unknown>) {
      super(args ?? {})
      const fields = args ?? {}
      this.status = typeof fields.status === "number" ? fields.status : defaults.status
      const resolvedCode = typeof fields.code === "string" ? fields.code : defaultCode
      if (resolvedCode !== undefined) this.code = resolvedCode
      const resolvedWhy = typeof fields.why === "string" ? fields.why : defaults.why
      if (resolvedWhy !== undefined) this.why = resolvedWhy
      const resolvedFix = typeof fields.fix === "string" ? fields.fix : defaults.fix
      if (resolvedFix !== undefined) this.fix = resolvedFix
      if (defaults.links !== undefined) this.links = defaults.links
      if (
        fields.details !== undefined &&
        typeof fields.details === "object" &&
        fields.details !== null
      ) {
        this.details = fields.details as Record<string, unknown>
      }
      const msg =
        typeof fields.message === "string"
          ? fields.message
          : typeof defaults.message === "function"
            ? defaults.message(fields)
            : (defaults.message ?? tag)
      this.message = msg
    }

    toHyperError(): HyperError {
      return toHyperErrorFromInit({
        status: this.status,
        code: this.code,
        message: this.message,
        why: this.why,
        fix: this.fix,
        links: this.links,
        details: this.details,
      })
    }
  }

  return CustomTaggedHttpError as unknown as new <
    A extends Record<string, unknown> = Record<string, never>,
  >(
    args: keyof A extends never ? void | Record<string, never> : A,
  ) => Error & Readonly<A> & TaggedHttpErrorInstance<Tag>
}

/** Allowed return values from an Effect error / defect mapper. */
export type EffectErrorResult = Response | HyperError | HyperErrorInit | number

/** Mapper for a single tagged error: either a numeric HTTP status or a handler function. */
export type EffectErrorMapper<E = unknown> =
  number | ((error: E, ctx: InternalHandlerCtx) => EffectErrorResult | undefined)

/** Map from Effect error `_tag` strings to HTTP mappers. */
export type EffectErrorMap = Readonly<Record<string, EffectErrorMapper<any>>>

/** Error-mapping configuration consumed by `causeToResponse`. */
export interface ErrorMappingOptions {
  readonly errors?: EffectErrorMap | undefined
  readonly onError?:
    ((error: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined) | undefined
  readonly onDefect?:
    ((defect: unknown, ctx: InternalHandlerCtx) => EffectErrorResult | undefined) | undefined
}

function toHyperErrorFromInit(init: {
  readonly status?: number | undefined
  readonly code?: string | undefined
  readonly message: string
  readonly why?: string | undefined
  readonly fix?: string | undefined
  readonly links?: readonly string[] | undefined
  readonly details?: Record<string, unknown> | undefined
  readonly cause?: unknown
}): HyperError {
  const payload: HyperErrorInit = {
    message: init.message,
    ...(init.status !== undefined && { status: init.status }),
    ...(init.code !== undefined && { code: init.code }),
    ...(init.why !== undefined && { why: init.why }),
    ...(init.fix !== undefined && { fix: init.fix }),
    ...(init.links !== undefined && { links: init.links }),
    ...(init.details !== undefined && { details: init.details }),
    ...(init.cause !== undefined && { cause: init.cause }),
  }
  return new HyperError(payload)
}

export type EffectCauseOutcome =
  | { readonly kind: "response"; readonly response: Response }
  | { readonly kind: "error"; readonly error: HyperError }

function resultToOutcome(
  result: EffectErrorResult,
  fallbackTag?: string,
  err?: unknown,
): EffectCauseOutcome {
  if (result instanceof Response) return { kind: "response", response: result }
  if (result instanceof HyperError) return { kind: "error", error: result }
  if (typeof result === "number") {
    const own = (err as { message?: unknown } | null | undefined)?.message
    // A server error's message can hold internals such as SQL. Use a mapper to expose one.
    const message =
      result < 500 && typeof own === "string" && own !== ""
        ? own
        : (fallbackTag ?? "Request failed.")
    const code = fallbackTag ? toSnakeCase(fallbackTag) : undefined
    return {
      kind: "error",
      error: new HyperError({
        status: result,
        message,
        ...(code !== undefined && { code }),
      }),
    }
  }
  return { kind: "error", error: toHyperErrorFromInit(result) }
}

function isHttpErrorLike(u: unknown): u is { toHyperError(): HyperError } {
  return (
    typeof u === "object" &&
    u !== null &&
    HTTP_ERROR_BRAND in u &&
    typeof (u as { toHyperError?: unknown }).toHyperError === "function"
  )
}

function getTag(u: unknown): string | undefined {
  if (typeof u !== "object" || u === null) return undefined
  const t = (u as { _tag?: unknown })._tag
  return typeof t === "string" ? t : undefined
}

/**
 * Project an Effect failure `Cause` into a `HyperError` (so `@hyper/core` drops
 * staged response side effects and runs `request.onError` / `formatError`) or an
 * explicit raw `Response` when the failure or mapper returned one directly.
 */
export function causeToOutcome(
  cause: Cause.Cause<unknown>,
  ctx: InternalHandlerCtx,
  options: ErrorMappingOptions = {},
): EffectCauseOutcome {
  const errOpt = Cause.findErrorOption(cause)
  if (Option.isSome(errOpt)) {
    const err = errOpt.value
    if (err instanceof Response) return { kind: "response", response: err }
    if (err instanceof HyperError) return { kind: "error", error: err }

    const tag = getTag(err)
    if (tag !== undefined && options.errors !== undefined) {
      const mapper = options.errors[tag]
      if (mapper !== undefined) {
        if (typeof mapper === "number") {
          return resultToOutcome(mapper, tag, err)
        }
        const mapped = mapper(err, ctx)
        if (mapped !== undefined) {
          return resultToOutcome(mapped, tag, err)
        }
      }
    }

    if (isHttpErrorLike(err)) {
      return { kind: "error", error: err.toHyperError() }
    }

    if (options.onError !== undefined) {
      const mapped = options.onError(err, ctx)
      if (mapped !== undefined) {
        return resultToOutcome(mapped, tag, err)
      }
    }

    if (Schema.isSchemaError(err)) {
      return {
        kind: "error",
        error: new HyperError({
          status: 400,
          code: "validation_failed",
          message: err.message || "Schema validation failed.",
          why: "Input or domain data did not match the declared Effect Schema.",
          fix: "Check the request payload and correct any invalid fields.",
        }),
      }
    }

    if (Cause.isNoSuchElementError(err)) {
      return {
        kind: "error",
        error: new HyperError({
          status: 404,
          code: "not_found",
          message: err.message || "Resource not found.",
          why: "The requested value was absent (NoSuchElementError).",
        }),
      }
    }

    if (Cause.isTimeoutError(err)) {
      logUnhandled(err)
      return {
        kind: "error",
        error: new HyperError({
          status: 504,
          code: "request_timeout",
          message: "Operation timed out.",
          why: "An Effect timeout expired before the operation completed.",
          cause: err,
        }),
      }
    }

    if (Cause.isIllegalArgumentError(err)) {
      return {
        kind: "error",
        error: new HyperError({
          status: 400,
          code: "illegal_argument",
          message: err.message || "Illegal argument.",
          why: "One or more arguments were invalid.",
        }),
      }
    }

    logUnhandled(err)
    return { kind: "error", error: asHyperError(err) }
  }

  if (Cause.hasInterruptsOnly(cause)) {
    return {
      kind: "error",
      error: new HyperError({
        status: 499,
        code: "request_interrupted",
        message: "Request was interrupted.",
        why: "The Effect fiber handling this request was interrupted (for example, client disconnect or timeout).",
      }),
    }
  }

  const defectRes = Cause.findDefect(cause)
  if (Result.isSuccess(defectRes)) {
    const defect = defectRes.success
    if (options.onDefect !== undefined) {
      const mapped = options.onDefect(defect, ctx)
      if (mapped !== undefined) {
        return resultToOutcome(mapped, undefined, defect)
      }
    }
    if (defect instanceof HyperError) {
      return { kind: "error", error: defect }
    }
    logUnhandled(defect)
    return {
      kind: "error",
      error: new HyperError({
        status: 500,
        code: "internal_error",
        message: "Internal Server Error",
        why: "An unexpected defect occurred while executing the Effect handler.",
        fix: "Check server logs for the defect trace.",
        cause: defect,
      }),
    }
  }

  logUnhandled(Cause.pretty(cause))
  return { kind: "error", error: asHyperError(undefined) }
}

/**
 * Project an Effect failure `Cause` into a Hyper HTTP `Response`.
 *
 * Precedence for typed failures (`Fail`):
 * `Response` → `HyperError` → `errors[_tag]` → `HttpError` / `TaggedHttpError` →
 * `onError` → built-in Effect errors (`SchemaError` 400, `NoSuchElementError` 404,
 * `TimeoutError` 504, `IllegalArgumentError` 400) → safe 500 `HyperError`.
 *
 * Interrupts return 499; defects invoke `onDefect` or return a safe 500.
 */
export function causeToResponse(
  cause: Cause.Cause<unknown>,
  ctx: InternalHandlerCtx,
  options: ErrorMappingOptions = {},
): Response {
  const outcome = causeToOutcome(cause, ctx, options)
  return outcome.kind === "response" ? outcome.response : errorResponse(outcome.error)
}

/** Core never sees these as thrown errors, and the client only gets a generic 500. */
function logUnhandled(error: unknown): void {
  console.error("hyper: unhandled error", error)
}

function toSnakeCase(s: string): string {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
}
