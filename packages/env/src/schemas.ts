/**
 * Zero-dependency Standard Schema v1 builders tuned for environment variables.
 *
 * Every builder implements the Standard Schema v1 protocol (`~standard`), so
 * you can use `e.*` standalone or mix freely with Valibot, Zod, and ArkType.
 */

export interface StandardSchemaIssue {
  readonly message: string
  readonly path?: readonly (PropertyKey | { readonly key: PropertyKey })[]
}

export type StandardSchemaResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: readonly StandardSchemaIssue[] }

export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": {
    readonly version: 1
    readonly vendor: string
    readonly validate: (
      value: unknown,
    ) => StandardSchemaResult<Output> | Promise<StandardSchemaResult<Output>>
    readonly types?: {
      readonly input: Input
      readonly output: Output
    }
  }
}

export type InferSchemaOutput<S> = S extends StandardSchemaV1<unknown, infer O> ? O : never

/** Metadata carried on built-in schemas and `secret(...)` wrappers. */
export interface EnvFieldMeta {
  readonly secret?: boolean | undefined
  readonly description?: string | undefined
  readonly example?: string | undefined
  readonly defaultValue?: unknown
  readonly optional?: boolean | undefined
  readonly minLength?: number | undefined
}

export const ENV_FIELD_META: unique symbol = Symbol.for("@hyper/env/field-meta")

export type EnvSchema<Output> = StandardSchemaV1<unknown, Output> & {
  readonly [ENV_FIELD_META]?: EnvFieldMeta
}

export function getFieldMeta(schema: unknown): EnvFieldMeta | undefined {
  if (schema === null || typeof schema !== "object") return undefined
  return (schema as Record<PropertyKey, unknown>)[ENV_FIELD_META] as EnvFieldMeta | undefined
}

function makeSchema<Output>(
  validate: (value: unknown) => StandardSchemaResult<Output>,
  meta: EnvFieldMeta,
): EnvSchema<Output> {
  const schema: EnvSchema<Output> = {
    "~standard": {
      version: 1,
      vendor: "@hyper/env",
      validate,
    },
    [ENV_FIELD_META]: meta,
  }
  return schema
}

function fail(message: string): { readonly issues: readonly StandardSchemaIssue[] } {
  return { issues: [{ message }] }
}

export interface BaseOptions<T> {
  readonly description?: string
  readonly example?: string
  readonly default?: T
  readonly optional?: boolean
}

export interface StringOptions extends BaseOptions<string> {
  readonly minLength?: number
  readonly maxLength?: number
  readonly pattern?: RegExp
  readonly trim?: boolean
}

export interface NumberOptions extends BaseOptions<number> {
  readonly min?: number
  readonly max?: number
}

export interface PortOptions extends BaseOptions<number> {
  readonly allowZero?: boolean
}

export interface UrlOptions extends BaseOptions<string> {
  /** Allowed protocols without trailing colon, e.g. `["https"]` or `["postgres", "postgresql"]`. */
  readonly protocols?: readonly string[]
}

export interface CsvOptions extends BaseOptions<readonly string[]> {
  readonly separator?: string
  readonly minItems?: number
  readonly maxItems?: number
}

export interface JsonOptions<T> extends BaseOptions<T> {
  /** Optional Standard Schema to validate the parsed JSON value. */
  readonly schema?: StandardSchemaV1<unknown, T>
  /** Maximum JSON nesting depth to prevent stack/CPU exhaustion. Default: `32`. */
  readonly maxDepth?: number
  /** Maximum byte length of the JSON string. Default: `65_536`. */
  readonly maxBytes?: number
}

export interface DurationOptions extends BaseOptions<number> {
  readonly minMs?: number
  readonly maxMs?: number
}

export interface SecretOptions {
  /** Minimum character length enforced at boot. Default: `1` (refuses empty or whitespace-only). */
  readonly minLength?: number
  readonly description?: string
  readonly example?: string
}

function hasDefault<T>(opts: BaseOptions<T> | undefined): opts is BaseOptions<T> & { default: T } {
  return opts !== undefined && Object.hasOwn(opts, "default") && opts.default !== undefined
}

function isMissing(value: unknown): boolean {
  return value === undefined || value === null
}

function validateJsonDepth(value: unknown, maxDepth: number, depth = 0): boolean {
  if (depth > maxDepth) return false
  if (value === null || typeof value !== "object") return true
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!validateJsonDepth(value[i], maxDepth, depth + 1)) return false
    }
    return true
  }
  const values = Object.values(value)
  for (let i = 0; i < values.length; i++) {
    if (!validateJsonDepth(values[i], maxDepth, depth + 1)) return false
  }
  return true
}

const DURATION_RE = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i
const DURATION_UNITS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}

const TRUE_VALUES = new Set(["true", "1", "yes", "on"])
const FALSE_VALUES = new Set(["false", "0", "no", "off"])

/**
 * Wrap any Standard Schema (built-in `e.*`, Valibot, Zod, or ArkType) to mark
 * the variable as a secret.
 *
 * Secret fields are:
 * - automatically registered in `SECRET_PATHS` for `@hyper/log` redaction
 * - masked as `"[REDACTED]"` in `console.log(env)`, `Bun.inspect(env)`, and `JSON.stringify(env)`
 * - redacted from validation error messages
 * - checked for non-empty / `minLength` at boot (refusing whitespace-only values)
 */
export function secret<S extends StandardSchemaV1>(
  schema: S,
  options: SecretOptions = {},
): EnvSchema<InferSchemaOutput<S>> {
  const prevMeta = getFieldMeta(schema)
  const minLength = options.minLength ?? prevMeta?.minLength ?? 1
  const meta: EnvFieldMeta = {
    ...prevMeta,
    secret: true,
    minLength,
    ...(options.description !== undefined ? { description: options.description } : {}),
    ...(options.example !== undefined ? { example: options.example } : {}),
  }

  return {
    "~standard": {
      version: 1,
      vendor: "@hyper/env",
      validate(value: unknown) {
        if (typeof value === "string") {
          const trimmed = value.trim()
          if (trimmed.length === 0) {
            return fail("Secret must not be empty or whitespace-only.")
          }
          if (value.length < minLength) {
            return fail(`Secret must be at least ${minLength} characters long.`)
          }
        }
        const res = schema["~standard"].validate(value)
        if (res instanceof Promise) {
          return res.then((resolved) => validateSecretOutput(resolved, minLength))
        }
        return validateSecretOutput(res, minLength)
      },
    },
    [ENV_FIELD_META]: meta,
  } as EnvSchema<InferSchemaOutput<S>>
}

function validateSecretOutput<O>(
  res: StandardSchemaResult<O>,
  minLength: number,
): StandardSchemaResult<O> {
  if (res.issues && res.issues.length > 0) return res
  const value = (res as { readonly value: O }).value
  if (typeof value === "string") {
    if (value.trim().length === 0) {
      return fail("Secret must not be empty or whitespace-only.")
    }
    if (value.length < minLength) {
      return fail(`Secret must be at least ${minLength} characters long.`)
    }
  }
  return res
}

function buildString(
  options?: StringOptions & { readonly optional: true },
): EnvSchema<string | undefined>
function buildString(options?: StringOptions): EnvSchema<string>
function buildString(options?: StringOptions): EnvSchema<string | undefined> {
  const fallback = hasDefault(options) ? options.default : undefined
  const isOpt = options?.optional === true || fallback !== undefined
  return makeSchema(
    (raw) => {
      if (isMissing(raw)) {
        if (fallback !== undefined) return { value: fallback }
        if (options?.optional === true) return { value: undefined }
        return fail("Required string is missing.")
      }
      if (typeof raw !== "string") return fail("Expected a string.")
      const value = options?.trim ? raw.trim() : raw
      if (options?.minLength !== undefined && value.length < options.minLength) {
        return fail(`Must be at least ${options.minLength} characters.`)
      }
      if (options?.maxLength !== undefined && value.length > options.maxLength) {
        return fail(`Must be at most ${options.maxLength} characters.`)
      }
      if (options?.pattern && !options.pattern.test(value)) {
        return fail(`Does not match required pattern ${options.pattern}.`)
      }
      return { value }
    },
    {
      description: options?.description,
      example: options?.example,
      defaultValue: fallback,
      optional: isOpt,
      minLength: options?.minLength,
    },
  )
}

function buildNumber(
  options?: NumberOptions & { readonly optional: true },
): EnvSchema<number | undefined>
function buildNumber(options?: NumberOptions): EnvSchema<number>
function buildNumber(options?: NumberOptions): EnvSchema<number | undefined> {
  const fallback = hasDefault(options) ? options.default : undefined
  const isOpt = options?.optional === true || fallback !== undefined
  return makeSchema(
    (raw) => {
      if (isMissing(raw)) {
        if (fallback !== undefined) return { value: fallback }
        if (options?.optional === true) return { value: undefined }
        return fail("Required number is missing.")
      }
      const n =
        typeof raw === "number"
          ? raw
          : typeof raw === "string" && raw.trim() !== ""
            ? Number(raw.trim())
            : Number.NaN
      if (!Number.isFinite(n)) return fail("Expected a finite number.")
      if (options?.min !== undefined && n < options.min) {
        return fail(`Must be at least ${options.min}.`)
      }
      if (options?.max !== undefined && n > options.max) {
        return fail(`Must be at most ${options.max}.`)
      }
      return { value: n }
    },
    {
      description: options?.description,
      example: options?.example,
      defaultValue: fallback,
      optional: isOpt,
    },
  )
}

function buildInt(
  options?: NumberOptions & { readonly optional: true },
): EnvSchema<number | undefined>
function buildInt(options?: NumberOptions): EnvSchema<number>
function buildInt(options?: NumberOptions): EnvSchema<number | undefined> {
  const fallback = hasDefault(options) ? options.default : undefined
  const isOpt = options?.optional === true || fallback !== undefined
  return makeSchema(
    (raw) => {
      if (isMissing(raw)) {
        if (fallback !== undefined) return { value: fallback }
        if (options?.optional === true) return { value: undefined }
        return fail("Required integer is missing.")
      }
      const trimmed = typeof raw === "string" ? raw.trim() : ""
      if (typeof raw === "string" && !/^[+-]?\d+$/.test(trimmed)) {
        return fail("Expected an integer.")
      }
      const n = typeof raw === "number" ? raw : Number(trimmed)
      if (!Number.isSafeInteger(n)) return fail("Expected a safe integer.")
      if (options?.min !== undefined && n < options.min) {
        return fail(`Must be at least ${options.min}.`)
      }
      if (options?.max !== undefined && n > options.max) {
        return fail(`Must be at most ${options.max}.`)
      }
      return { value: n }
    },
    {
      description: options?.description,
      example: options?.example,
      defaultValue: fallback,
      optional: isOpt,
    },
  )
}

function buildPort(
  options?: PortOptions & { readonly optional: true },
): EnvSchema<number | undefined>
function buildPort(options?: PortOptions): EnvSchema<number>
function buildPort(options?: PortOptions): EnvSchema<number | undefined> {
  const min = options?.allowZero ? 0 : 1
  const opts: NumberOptions = {
    min,
    max: 65_535,
    example: options?.example ?? "3000",
    ...(options?.description !== undefined ? { description: options.description } : {}),
    ...(options?.default !== undefined ? { default: options.default } : {}),
    ...(options?.optional !== undefined ? { optional: options.optional } : {}),
  }
  return buildInt(opts) as EnvSchema<number | undefined>
}

function buildBool(
  options?: BaseOptions<boolean> & { readonly optional: true },
): EnvSchema<boolean | undefined>
function buildBool(options?: BaseOptions<boolean>): EnvSchema<boolean>
function buildBool(options?: BaseOptions<boolean>): EnvSchema<boolean | undefined> {
  const fallback = hasDefault(options) ? options.default : undefined
  const isOpt = options?.optional === true || fallback !== undefined
  return makeSchema(
    (raw) => {
      if (isMissing(raw)) {
        if (fallback !== undefined) return { value: fallback }
        if (options?.optional === true) return { value: undefined }
        return fail("Required boolean is missing.")
      }
      if (typeof raw === "boolean") return { value: raw }
      if (typeof raw !== "string") return fail("Expected a boolean string (true/false/1/0/yes/no).")
      const normalized = raw.trim().toLowerCase()
      if (TRUE_VALUES.has(normalized)) return { value: true }
      if (FALSE_VALUES.has(normalized)) return { value: false }
      return fail('Expected boolean ("true", "false", "1", "0", "yes", "no", "on", or "off").')
    },
    {
      description: options?.description,
      example: options?.example ?? "false",
      defaultValue: fallback,
      optional: isOpt,
    },
  )
}

function buildUrl(options?: UrlOptions & { readonly optional: true }): EnvSchema<string | undefined>
function buildUrl(options?: UrlOptions): EnvSchema<string>
function buildUrl(options?: UrlOptions): EnvSchema<string | undefined> {
  const fallback = hasDefault(options) ? options.default : undefined
  const isOpt = options?.optional === true || fallback !== undefined
  const allowedProtocols = options?.protocols?.map((p) =>
    p.endsWith(":") ? p.toLowerCase() : `${p.toLowerCase()}:`,
  )
  return makeSchema(
    (raw) => {
      if (isMissing(raw)) {
        if (fallback !== undefined) return { value: fallback }
        if (options?.optional === true) return { value: undefined }
        return fail("Required URL is missing.")
      }
      if (typeof raw !== "string") return fail("Expected a URL string.")
      const trimmed = raw.trim()
      let parsed: URL
      try {
        parsed = new URL(trimmed)
      } catch {
        return fail("Expected a valid URL.")
      }
      if (allowedProtocols && !allowedProtocols.includes(parsed.protocol.toLowerCase())) {
        return fail(`URL protocol must be one of: ${options?.protocols?.join(", ")}.`)
      }
      return { value: trimmed }
    },
    {
      description: options?.description,
      example: options?.example ?? "https://example.com",
      defaultValue: fallback,
      optional: isOpt,
    },
  )
}

function buildEnum<const T extends readonly [string, ...string[]]>(
  values: T,
  options?: BaseOptions<T[number]> & { readonly optional: true },
): EnvSchema<T[number] | undefined>
function buildEnum<const T extends readonly [string, ...string[]]>(
  values: T,
  options?: BaseOptions<T[number]>,
): EnvSchema<T[number]>
function buildEnum<const T extends readonly [string, ...string[]]>(
  values: T,
  options?: BaseOptions<T[number]>,
): EnvSchema<T[number] | undefined> {
  const fallback = hasDefault(options) ? options.default : undefined
  const isOpt = options?.optional === true || fallback !== undefined
  const allowed = new Set<string>(values)
  return makeSchema(
    (raw) => {
      if (isMissing(raw)) {
        if (fallback !== undefined) return { value: fallback }
        if (options?.optional === true) return { value: undefined }
        return fail(`Required value is missing. Expected one of: ${values.join(", ")}.`)
      }
      if (typeof raw !== "string" || !allowed.has(raw)) {
        return fail(`Expected one of: ${values.join(", ")}.`)
      }
      return { value: raw as T[number] }
    },
    {
      description: options?.description,
      example: options?.example ?? values[0],
      defaultValue: fallback,
      optional: isOpt,
    },
  )
}

function buildCsv(
  options?: CsvOptions & { readonly optional: true },
): EnvSchema<readonly string[] | undefined>
function buildCsv(options?: CsvOptions): EnvSchema<readonly string[]>
function buildCsv(options?: CsvOptions): EnvSchema<readonly string[] | undefined> {
  const fallback = hasDefault(options) ? options.default : undefined
  const isOpt = options?.optional === true || fallback !== undefined
  const sep = options?.separator ?? ","
  return makeSchema(
    (raw) => {
      if (isMissing(raw)) {
        if (fallback !== undefined) return { value: Object.freeze([...fallback]) }
        if (options?.optional === true) return { value: undefined }
        return fail("Required comma-separated list is missing.")
      }
      if (typeof raw !== "string") return fail("Expected a comma-separated string.")
      const items = raw
        .split(sep)
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
      if (options?.minItems !== undefined && items.length < options.minItems) {
        return fail(`Expected at least ${options.minItems} item(s).`)
      }
      if (options?.maxItems !== undefined && items.length > options.maxItems) {
        return fail(`Expected at most ${options.maxItems} item(s).`)
      }
      return { value: Object.freeze(items) }
    },
    {
      description: options?.description,
      example: options?.example ?? "a,b,c",
      defaultValue: fallback,
      optional: isOpt,
    },
  )
}

function buildJson<T = unknown>(
  options?: JsonOptions<T> & { readonly optional: true },
): EnvSchema<T | undefined>
function buildJson<T = unknown>(options?: JsonOptions<T>): EnvSchema<T>
function buildJson<T = unknown>(options?: JsonOptions<T>): EnvSchema<T | undefined> {
  const fallback = hasDefault(options) ? options.default : undefined
  const isOpt = options?.optional === true || fallback !== undefined
  const maxDepth = options?.maxDepth ?? 32
  const maxBytes = options?.maxBytes ?? 65_536
  return makeSchema<T | undefined>(
    (raw) => {
      if (isMissing(raw)) {
        if (fallback !== undefined) return { value: fallback }
        if (options?.optional === true) return { value: undefined }
        return fail("Required JSON value is missing.")
      }
      if (typeof raw !== "string") return fail("Expected a JSON string.")
      if (Buffer.byteLength(raw, "utf8") > maxBytes) {
        return fail(`JSON value exceeds maxBytes (${maxBytes}).`)
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        return fail("Expected valid JSON.")
      }
      if (!validateJsonDepth(parsed, maxDepth)) {
        return fail(`JSON nesting depth exceeds maximum (${maxDepth}).`)
      }
      if (options?.schema) {
        const res = options.schema["~standard"].validate(parsed)
        if (res instanceof Promise) {
          return fail("Async schemas inside e.json() are not supported synchronously.")
        }
        return res
      }
      return { value: parsed as T }
    },
    {
      description: options?.description,
      example: options?.example ?? "{}",
      defaultValue: fallback,
      optional: isOpt,
    },
  )
}

function buildDuration(
  options?: DurationOptions & { readonly optional: true },
): EnvSchema<number | undefined>
function buildDuration(options?: DurationOptions): EnvSchema<number>
function buildDuration(options?: DurationOptions): EnvSchema<number | undefined> {
  const fallback = hasDefault(options) ? options.default : undefined
  const isOpt = options?.optional === true || fallback !== undefined
  return makeSchema(
    (raw) => {
      if (isMissing(raw)) {
        if (fallback !== undefined) return { value: fallback }
        if (options?.optional === true) return { value: undefined }
        return fail("Required duration is missing.")
      }
      if (typeof raw !== "string") return fail('Expected a duration string (e.g. "30s", "5m").')
      const match = DURATION_RE.exec(raw.trim())
      if (!match)
        return fail('Expected a duration string like "500ms", "30s", "5m", "2h", or "1d".')
      const amount = Number(match[1])
      const unit = (match[2] ?? "ms").toLowerCase()
      const factor = DURATION_UNITS[unit]
      if (!Number.isFinite(amount) || factor === undefined) {
        return fail("Invalid duration.")
      }
      const ms = Math.round(amount * factor)
      if (!Number.isSafeInteger(ms)) return fail("Duration exceeds safe integer range.")
      if (options?.minMs !== undefined && ms < options.minMs) {
        return fail(`Duration must be at least ${options.minMs}ms.`)
      }
      if (options?.maxMs !== undefined && ms > options.maxMs) {
        return fail(`Duration must be at most ${options.maxMs}ms.`)
      }
      return { value: ms }
    },
    {
      description: options?.description,
      example: options?.example ?? "30s",
      defaultValue: fallback,
      optional: isOpt,
    },
  )
}

/**
 * Built-in zero-dependency Standard Schema v1 builders for environment variables.
 *
 * ```ts
 * import { createEnv, e, secret } from "@hyper/env"
 *
 * export const env = createEnv({
 *   server: {
 *     PORT: e.port({ default: 3000 }),
 *     DEBUG: e.bool({ default: false }),
 *     DATABASE_URL: secret(e.url({ protocols: ["postgres", "postgresql"] })),
 *   },
 * })
 * ```
 */
export interface EnvBuilders {
  readonly string: {
    (options: StringOptions & { readonly optional: true }): EnvSchema<string | undefined>
    (options?: StringOptions): EnvSchema<string>
  }
  readonly number: {
    (options: NumberOptions & { readonly optional: true }): EnvSchema<number | undefined>
    (options?: NumberOptions): EnvSchema<number>
  }
  readonly int: {
    (options: NumberOptions & { readonly optional: true }): EnvSchema<number | undefined>
    (options?: NumberOptions): EnvSchema<number>
  }
  readonly port: {
    (options: PortOptions & { readonly optional: true }): EnvSchema<number | undefined>
    (options?: PortOptions): EnvSchema<number>
  }
  readonly bool: {
    (options: BaseOptions<boolean> & { readonly optional: true }): EnvSchema<boolean | undefined>
    (options?: BaseOptions<boolean>): EnvSchema<boolean>
  }
  readonly url: {
    (options: UrlOptions & { readonly optional: true }): EnvSchema<string | undefined>
    (options?: UrlOptions): EnvSchema<string>
  }
  readonly enum: {
    <const T extends readonly [string, ...string[]]>(
      values: T,
      options: BaseOptions<T[number]> & { readonly optional: true },
    ): EnvSchema<T[number] | undefined>
    <const T extends readonly [string, ...string[]]>(
      values: T,
      options?: BaseOptions<T[number]>,
    ): EnvSchema<T[number]>
  }
  readonly csv: {
    (options: CsvOptions & { readonly optional: true }): EnvSchema<readonly string[] | undefined>
    (options?: CsvOptions): EnvSchema<readonly string[]>
  }
  readonly json: {
    <T = unknown>(options: JsonOptions<T> & { readonly optional: true }): EnvSchema<T | undefined>
    <T = unknown>(options?: JsonOptions<T>): EnvSchema<T>
  }
  readonly duration: {
    (options: DurationOptions & { readonly optional: true }): EnvSchema<number | undefined>
    (options?: DurationOptions): EnvSchema<number>
  }
}

export const e: EnvBuilders = {
  string: buildString,
  number: buildNumber,
  int: buildInt,
  port: buildPort,
  bool: buildBool,
  url: buildUrl,
  enum: buildEnum,
  csv: buildCsv,
  json: buildJson,
  duration: buildDuration,
}
