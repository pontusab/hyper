/**
 * `createEnv()` — synchronous, type-safe, secret-aware environment validation for Bun.
 *
 * Security defaults:
 * - Secret values (`secret(...)`) are automatically masked in `console.log(env)`,
 *   `Bun.inspect(env)`, `JSON.stringify(env)`, validation errors, and `@hyper/log`
 *   (via `@hyper/core`'s `SECRET_PATHS` symbol).
 * - Empty strings (`""`) are treated as `undefined` by default so unset container
 *   variables fail required checks instead of sneaking through as `""`.
 * - Returned `env` is a frozen Proxy: mutation and undeclared property reads throw
 *   immediately (no silent `undefined` typos).
 */

import type { EnvPreset, EnvSchemaShape } from "./presets.ts"
import {
  type InferSchemaOutput,
  type StandardSchemaIssue,
  type StandardSchemaResult,
  type StandardSchemaV1,
  getFieldMeta,
} from "./schemas.ts"

/** Matches `@hyper/core`'s `SECRET_PATHS` symbol so `@hyper/log` redacts automatically. */
const CORE_SECRET_PATHS: unique symbol = Symbol.for("@hyper/core/secret-paths")
const ENV_META: unique symbol = Symbol.for("@hyper/env/meta")
const INSPECT_CUSTOM: unique symbol = Symbol.for("nodejs.util.inspect.custom")

type UnionToIntersection<U> = (U extends unknown ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never

type MergePresetServers<P extends readonly EnvPreset[]> = P extends readonly []
  ? Record<never, never>
  : UnionToIntersection<P[number]["server"]>

type Simplify<T> = { [K in keyof T]: T[K] } & {}

type InferShape<S> = {
  readonly [K in keyof S]: InferSchemaOutput<S[K]>
}

export interface EnvValidationIssue {
  readonly key: string
  readonly message: string
  readonly isSecret: boolean
}

export class EnvValidationError extends Error {
  readonly issues: readonly EnvValidationIssue[]
  readonly why: string
  readonly fix: string

  constructor(issues: readonly EnvValidationIssue[]) {
    const lines = issues.map((i) => `  - ${i.key}: ${i.message}`).join("\n")
    super(`Invalid environment variables (${issues.length}):\n${lines}`)
    this.name = "EnvValidationError"
    this.issues = Object.freeze([...issues])
    this.why = `${issues.length} environment variable(s) failed validation at startup.`
    this.fix = `Set or fix ${issues.map((i) => i.key).join(", ")} in your .env file or host environment.`
  }
}

export interface CreateEnvOptions<
  TServer extends EnvSchemaShape = Record<never, never>,
  TClient extends EnvSchemaShape = Record<never, never>,
  TExtends extends readonly EnvPreset[] = readonly [],
  TPrefix extends string | undefined = undefined,
> {
  /** Server-only environment variables (blocked in browser runtimes). */
  readonly server?: TServer
  /** Public client variables; every key must start with `clientPrefix`. */
  readonly client?: TClient
  /** Required prefix for `client` keys (e.g. `"PUBLIC_"`). */
  readonly clientPrefix?: TPrefix
  /** Reusable presets (`fly()`, `railway()`, `render()`, `vercel()`, `stripeEnv()`, …). */
  readonly extends?: TExtends
  /** Source record to read from. Defaults to `Bun.env` / `process.env`. */
  readonly source?: Readonly<Record<string, string | undefined>>
  /** Treat `""` as `undefined` before validation. Default: `true`. */
  readonly emptyStringAsUndefined?: boolean
  /** Throw when accessing an undeclared property on `env`. Default: `true`. */
  readonly strict?: boolean
  /** Override server/browser detection (primarily for testing). */
  readonly isServer?: boolean
  /**
   * Skip schema validation and return raw source values.
   * **Weakens boot safety:** opt in explicitly (e.g. container build steps without secrets).
   * Default: `false`.
   */
  readonly skipValidation?: boolean
  /** Custom error handler invoked when validation fails. Defaults to throwing `EnvValidationError`. */
  readonly onValidationError?: (error: EnvValidationError) => never
}

export type CreateEnvResult<
  TServer extends EnvSchemaShape,
  TClient extends EnvSchemaShape,
  TExtends extends readonly EnvPreset[],
> = Simplify<
  Omit<InferShape<MergePresetServers<TExtends>>, keyof TServer | keyof TClient> &
    InferShape<TServer> &
    InferShape<TClient>
>

interface EnvMetaRecord {
  readonly keys: readonly string[]
  readonly serverKeys: ReadonlySet<string>
  readonly clientKeys: ReadonlySet<string>
  readonly secretKeys: readonly string[]
  readonly schemas: Readonly<Record<string, StandardSchemaV1>>
  readonly explicitSource: Readonly<Record<string, string | undefined>> | undefined
  readonly emptyStringAsUndefined: boolean
}

function defaultSource(): Readonly<Record<string, string | undefined>> {
  if (typeof Bun !== "undefined" && Bun.env) return Bun.env
  if (typeof process !== "undefined" && process.env) return process.env
  return {}
}

function detectIsServer(): boolean {
  if (typeof Bun !== "undefined") return true
  return typeof (globalThis as { window?: unknown }).window === "undefined"
}

/**
 * Redact the raw value from a third-party validator's error message so secrets
 * never leak into logs or crash output (e.g. `Invalid URL: Received "postgres://…"`).
 *
 * Quoted occurrences are always replaced; unquoted substring replacement only runs
 * for values of length >= 4 so 1–3 char invalid secrets do not corrupt static error
 * text or act as a character-presence oracle.
 */
function redactErrorMessage(message: string, rawValue: string | undefined): string {
  let out = message.replace(/(received\s+)"[\s\S]*$/i, "$1[redacted]")
  if (rawValue === undefined || rawValue === "") return out
  out = out
    .replaceAll(JSON.stringify(rawValue), "[redacted]")
    .replaceAll(`"${rawValue}"`, "[redacted]")
  if (rawValue.length >= 4) {
    out = out.replaceAll(rawValue, "[redacted]")
  }
  return out
}

function formatIssueMessage(
  issues: readonly { readonly message: string }[],
  rawValue: string | undefined,
): string {
  return issues.map((issue) => redactErrorMessage(String(issue.message), rawValue)).join("; ")
}

function collectMergedSchemas(options: {
  readonly server?: EnvSchemaShape | undefined
  readonly client?: EnvSchemaShape | undefined
  readonly clientPrefix?: string | undefined
  readonly extends?: readonly EnvPreset[] | undefined
}): {
  readonly merged: Record<string, StandardSchemaV1>
  readonly serverKeys: Set<string>
  readonly clientKeys: Set<string>
  readonly secretKeys: string[]
} {
  const merged: Record<string, StandardSchemaV1> = {}
  const serverKeys = new Set<string>()
  const clientKeys = new Set<string>()

  if (options.extends) {
    for (const preset of options.extends) {
      for (const [key, schema] of Object.entries(preset.server)) {
        if (options.clientPrefix && key.startsWith(options.clientPrefix)) {
          throw new Error(
            `Preset "${preset.name}" server env variable "${key}" must not start with clientPrefix "${options.clientPrefix}". Move it to \`client\` or rename it.`,
          )
        }
        merged[key] = schema
        serverKeys.add(key)
      }
    }
  }

  if (options.server) {
    for (const [key, schema] of Object.entries(options.server)) {
      if (options.clientPrefix && key.startsWith(options.clientPrefix)) {
        throw new Error(
          `Server env variable "${key}" must not start with clientPrefix "${options.clientPrefix}". Move it to \`client\` or rename it.`,
        )
      }
      merged[key] = schema
      serverKeys.add(key)
    }
  }

  if (options.client) {
    const prefix = options.clientPrefix
    if (!prefix) {
      throw new Error(
        '`clientPrefix` is required whenever `client` variables are declared (e.g. `clientPrefix: "PUBLIC_"`).',
      )
    }
    for (const [key, schema] of Object.entries(options.client)) {
      if (!key.startsWith(prefix)) {
        throw new Error(`Client env variable "${key}" must start with clientPrefix "${prefix}".`)
      }
      if (getFieldMeta(schema)?.secret) {
        throw new Error(
          `Client env variable "${key}" cannot be marked with secret(). Move secrets to \`server\`.`,
        )
      }
      if (serverKeys.has(key)) {
        throw new Error(
          `Environment variable "${key}" cannot be declared in both \`server\`/\`extends\` and \`client\`.`,
        )
      }
      merged[key] = schema
      clientKeys.add(key)
    }
  }

  const secretKeys: string[] = []
  for (const [key, schema] of Object.entries(merged)) {
    if (getFieldMeta(schema)?.secret) {
      secretKeys.push(key)
    }
  }

  return { merged, serverKeys, clientKeys, secretKeys }
}

function createRedactedView(
  target: Readonly<Record<string, unknown>>,
  secretSet: ReadonlySet<string>,
): Record<string, unknown> {
  const view: Record<string, unknown> = {}
  for (const key of Object.keys(target)) {
    view[key] = secretSet.has(key) ? "[REDACTED]" : target[key]
  }
  return view
}

function wrapEnvProxy<T extends Record<string, unknown>>(
  parsed: T,
  meta: EnvMetaRecord,
  options: { readonly strict: boolean; readonly isServer: boolean },
): T {
  const secretSet = new Set(meta.secretKeys)
  const declared = new Set(meta.keys)

  // Attach @hyper/core SECRET_PATHS symbol & internal metadata (non-enumerable).
  Object.defineProperty(parsed, CORE_SECRET_PATHS, {
    value: Object.freeze([...meta.secretKeys]),
    enumerable: false,
  })
  Object.defineProperty(parsed, ENV_META, {
    value: Object.freeze(meta),
    enumerable: false,
  })
  Object.defineProperty(parsed, "toJSON", {
    value: () => createRedactedView(parsed, secretSet),
    enumerable: false,
  })
  Object.defineProperty(parsed, INSPECT_CUSTOM, {
    value: () => createRedactedView(parsed, secretSet),
    enumerable: false,
  })
  const bunInspectSym: symbol | undefined =
    typeof Bun !== "undefined" ? Bun.inspect?.custom : undefined
  if (bunInspectSym && bunInspectSym !== (INSPECT_CUSTOM as symbol)) {
    Object.defineProperty(parsed, bunInspectSym, {
      value: () => createRedactedView(parsed, secretSet),
      enumerable: false,
    })
  }

  Object.freeze(parsed)

  return new Proxy(parsed, {
    get(target, prop, receiver) {
      // Allow standard JS/runtime inspection & non-thenable check (`await env`).
      if (typeof prop === "symbol") {
        return Reflect.get(target, prop, receiver)
      }
      if (prop === "then") return undefined
      if (prop === "toJSON" || prop === "toString" || prop === "valueOf") {
        return Reflect.get(target, prop, receiver)
      }

      if (!options.isServer && meta.serverKeys.has(prop)) {
        throw new Error(
          `Attempted to access server-only environment variable "${prop}" on the client.`,
        )
      }

      if (options.strict && !declared.has(prop)) {
        throw new Error(
          `Environment variable "${prop}" is not declared in createEnv(). Declare it in \`server\` or \`client\` before reading it.`,
        )
      }

      return Reflect.get(target, prop, receiver)
    },
    set(_target, prop) {
      throw new TypeError(`Cannot mutate read-only environment variable "${String(prop)}".`)
    },
    deleteProperty(_target, prop) {
      throw new TypeError(`Cannot delete read-only environment variable "${String(prop)}".`)
    },
    defineProperty(_target, prop) {
      throw new TypeError(`Cannot redefine read-only environment variable "${String(prop)}".`)
    },
  })
}

interface PreparedEnvSetup {
  readonly emptyAsUndef: boolean
  readonly strict: boolean
  readonly isServer: boolean
  readonly source: Readonly<Record<string, string | undefined>>
  readonly explicitSource: Readonly<Record<string, string | undefined>> | undefined
  readonly merged: Record<string, StandardSchemaV1>
  readonly serverKeys: Set<string>
  readonly clientKeys: Set<string>
  readonly secretKeys: string[]
  readonly keys: string[]
}

function prepareEnvSetup(options: {
  readonly server?: EnvSchemaShape | undefined
  readonly client?: EnvSchemaShape | undefined
  readonly clientPrefix?: string | undefined
  readonly extends?: readonly EnvPreset[] | undefined
  readonly source?: Readonly<Record<string, string | undefined>> | undefined
  readonly emptyStringAsUndefined?: boolean | undefined
  readonly strict?: boolean | undefined
  readonly isServer?: boolean | undefined
}): PreparedEnvSetup {
  const emptyAsUndef = options.emptyStringAsUndefined ?? true
  const strict = options.strict ?? true
  const isServer = options.isServer ?? detectIsServer()
  const source = options.source ?? defaultSource()
  const { merged, serverKeys, clientKeys, secretKeys } = collectMergedSchemas(options)
  return {
    emptyAsUndef,
    strict,
    isServer,
    source,
    explicitSource: options.source,
    merged,
    serverKeys,
    clientKeys,
    secretKeys,
    keys: Object.keys(merged),
  }
}

function finalizeEnv<T extends Record<string, unknown>>(
  setup: PreparedEnvSetup,
  parsed: Record<string, unknown>,
): T {
  const meta: EnvMetaRecord = {
    keys: setup.keys,
    serverKeys: setup.serverKeys,
    clientKeys: setup.clientKeys,
    secretKeys: setup.secretKeys,
    schemas: setup.merged,
    explicitSource: setup.explicitSource,
    emptyStringAsUndefined: setup.emptyAsUndef,
  }
  return wrapEnvProxy(parsed, meta, { strict: setup.strict, isServer: setup.isServer }) as T
}

function finalizeSkipValidation<T extends Record<string, unknown>>(setup: PreparedEnvSetup): T {
  const parsed: Record<string, unknown> = {}
  for (const key of setup.keys) {
    if (!setup.isServer && setup.serverKeys.has(key)) continue
    const raw = setup.source[key]
    parsed[key] = setup.emptyAsUndef && raw === "" ? undefined : raw
  }
  return finalizeEnv<T>(setup, parsed)
}

function raiseValidationIssues(
  issues: readonly EnvValidationIssue[],
  onValidationError: ((error: EnvValidationError) => never) | undefined,
): void {
  if (issues.length === 0) return
  const err = new EnvValidationError(issues)
  if (onValidationError) onValidationError(err)
  throw err
}

/**
 * Validate and freeze environment variables synchronously at startup.
 *
 * Works standalone (`import { env } from "./env"`) and integrates directly with
 * `@hyper/core` and `@hyper/log` via `hyperEnv(env)`.
 */
export function createEnv<
  TServer extends EnvSchemaShape = Record<never, never>,
  TClient extends EnvSchemaShape = Record<never, never>,
  TExtends extends readonly EnvPreset[] = readonly [],
  TPrefix extends string | undefined = undefined,
>(
  options: CreateEnvOptions<TServer, TClient, TExtends, TPrefix>,
): CreateEnvResult<TServer, TClient, TExtends> {
  const setup = prepareEnvSetup(options)

  if (options.skipValidation) {
    return finalizeSkipValidation<CreateEnvResult<TServer, TClient, TExtends>>(setup)
  }

  const parsed: Record<string, unknown> = {}
  const issues: EnvValidationIssue[] = []

  for (const key of setup.keys) {
    if (!setup.isServer && setup.serverKeys.has(key)) continue
    const schema = setup.merged[key]!
    const isSecret = getFieldMeta(schema)?.secret === true
    const raw = setup.source[key]
    const input = setup.emptyAsUndef && raw === "" ? undefined : raw
    const result = schema["~standard"].validate(input)
    if (result instanceof Promise) {
      throw new Error(
        `Environment variable "${key}" uses an async Standard Schema validator. Use createEnvAsync() instead of createEnv().`,
      )
    }
    if (result.issues) {
      issues.push({
        key,
        message: formatIssueMessage(result.issues, raw),
        isSecret,
      })
    } else {
      parsed[key] = result.value
    }
  }

  raiseValidationIssues(issues, options.onValidationError)
  return finalizeEnv<CreateEnvResult<TServer, TClient, TExtends>>(setup, parsed)
}

/**
 * Async variant of `createEnv()` for schemas with async Standard Schema refinements.
 */
export async function createEnvAsync<
  TServer extends EnvSchemaShape = Record<never, never>,
  TClient extends EnvSchemaShape = Record<never, never>,
  TExtends extends readonly EnvPreset[] = readonly [],
  TPrefix extends string | undefined = undefined,
>(
  options: CreateEnvOptions<TServer, TClient, TExtends, TPrefix>,
): Promise<CreateEnvResult<TServer, TClient, TExtends>> {
  const setup = prepareEnvSetup(options)

  if (options.skipValidation) {
    return finalizeSkipValidation<CreateEnvResult<TServer, TClient, TExtends>>(setup)
  }

  const parsed: Record<string, unknown> = {}
  const issues: EnvValidationIssue[] = []

  for (const key of setup.keys) {
    if (!setup.isServer && setup.serverKeys.has(key)) continue
    const schema = setup.merged[key]!
    const isSecret = getFieldMeta(schema)?.secret === true
    const raw = setup.source[key]
    const input = setup.emptyAsUndef && raw === "" ? undefined : raw
    const result = await schema["~standard"].validate(input)
    if (result.issues) {
      issues.push({
        key,
        message: formatIssueMessage(result.issues, raw),
        isSecret,
      })
    } else {
      parsed[key] = result.value
    }
  }

  raiseValidationIssues(issues, options.onValidationError)
  return finalizeEnv<CreateEnvResult<TServer, TClient, TExtends>>(setup, parsed)
}

function readMeta(env: object): EnvMetaRecord {
  const meta = (env as Record<PropertyKey, unknown>)[ENV_META] as EnvMetaRecord | undefined
  if (!meta) {
    throw new Error("Expected an env object created by createEnv() or createEnvAsync().")
  }
  return meta
}

/** Return the list of variable names marked with `secret(...)`. */
export function getEnvSecrets(env: object): readonly string[] {
  return [...readMeta(env).secretKeys]
}

/**
 * Generate a documented `.env.example` string from a `createEnv()` instance.
 * Never includes real values — secrets always render as empty placeholders.
 */
export function toEnvExample(env: object): string {
  const meta = readMeta(env)
  const lines: string[] = []
  for (const key of meta.keys) {
    const schema = meta.schemas[key]
    const field = getFieldMeta(schema)
    if (field?.binding) continue
    const tags: string[] = []
    if (field?.secret) tags.push("secret")
    if (field?.optional) tags.push("optional")
    else tags.push("required")
    if (field?.minLength !== undefined && field.minLength > 1) {
      tags.push(`min ${field.minLength} chars`)
    }
    const header = [field?.description, tags.length > 0 ? `(${tags.join(", ")})` : ""]
      .filter(Boolean)
      .join(" ")
    if (header) lines.push(`# ${header}`)

    const placeholder = field?.secret
      ? ""
      : field?.defaultValue !== undefined
        ? formatExampleValue(field.defaultValue)
        : field?.example !== undefined
          ? field.example
          : ""

    lines.push(field?.optional && placeholder === "" ? `# ${key}=` : `${key}=${placeholder}`)
    lines.push("")
  }
  return `${lines.join("\n").trimEnd()}\n`
}

function formatExampleValue(value: unknown): string {
  if (Array.isArray(value)) return value.join(",")
  if (typeof value === "object" && value !== null) return JSON.stringify(value)
  return String(value)
}

function pickDeclaredSource(
  source: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
): Record<string, string | undefined> {
  const picked: Record<string, string | undefined> = {}
  for (const key of keys) {
    if (Object.hasOwn(source, key)) {
      picked[key] = source[key]
    }
  }
  return picked
}

function buildCombinedValidator<TOut>(
  keys: readonly string[],
  schemas: Readonly<Record<string, StandardSchemaV1>>,
  emptyAsUndef: boolean,
): (input: unknown) => StandardSchemaResult<TOut> | Promise<StandardSchemaResult<TOut>> {
  return (input: unknown) => {
    const src =
      input !== null && typeof input === "object" ? (input as Record<string, unknown>) : {}
    const out: Record<string, unknown> = {}
    const issues: StandardSchemaIssue[] = []

    const record = (
      key: string,
      rawStr: string | undefined,
      res: StandardSchemaResult<unknown>,
    ): void => {
      if (res.issues) {
        issues.push({ path: [key], message: formatIssueMessage(res.issues, rawStr) })
      } else {
        out[key] = res.value
      }
    }

    const runFrom = (
      start: number,
    ): StandardSchemaResult<TOut> | Promise<StandardSchemaResult<TOut>> => {
      for (let i = start; i < keys.length; i++) {
        const key = keys[i]!
        const raw = src[key]
        const rawStr = typeof raw === "string" ? raw : undefined
        const val = emptyAsUndef && raw === "" ? undefined : raw
        const res = schemas[key]!["~standard"].validate(val)
        if (res instanceof Promise) {
          return res.then((resolved) => {
            record(key, rawStr, resolved)
            return runFrom(i + 1)
          })
        }
        record(key, rawStr, res)
      }
      return issues.length > 0 ? { issues } : { value: out as TOut }
    }

    return runFrom(0)
  }
}

export type DefineEnvSchemaOptions<
  TServer extends EnvSchemaShape = Record<never, never>,
  TClient extends EnvSchemaShape = Record<never, never>,
  TExtends extends readonly EnvPreset[] = readonly [],
  TPrefix extends string | undefined = undefined,
> = Omit<CreateEnvOptions<TServer, TClient, TExtends, TPrefix>, "source">

export interface EnvSchemaDefinition<TOut extends Record<string, unknown>> extends StandardSchemaV1<
  unknown,
  TOut
> {
  /** Self-reference so `new Hyper().env(appEnv)` accepts it directly. */
  readonly schema: StandardSchemaV1<unknown, TOut>
  /** Secret variable names marked with `secret(...)` for automatic log redaction. */
  readonly secrets: readonly string[]
  /** Validate and return a frozen, secret-redacted env proxy (defaults to `Bun.env` / `process.env`). */
  parse(source?: Readonly<Record<string, unknown>>): TOut
  /** Async variant for schemas with async Standard Schema refinements. */
  parseAsync(source?: Readonly<Record<string, unknown>>): Promise<TOut>
}

/**
 * Define a reusable, lazy environment schema that works identically across Bun, Node.js,
 * and Cloudflare Workers (`new Hyper().env(appEnv)` + `cloudflare.serve(app)`).
 *
 * - Validates on demand (`appEnv.parse()`, `new Hyper().env(appEnv)`, or per-request on Workers)
 *   without eagerly reading `process.env` at module import time.
 * - Supports all `e.*` builders (including `e.binding<T>()`), `secret(...)`, and presets (`extends`).
 * - Works directly with `toEnvExample(appEnv)` and `getEnvSecrets(appEnv)`.
 */
export function defineEnvSchema<
  TServer extends EnvSchemaShape = Record<never, never>,
  TClient extends EnvSchemaShape = Record<never, never>,
  TExtends extends readonly EnvPreset[] = readonly [],
  TPrefix extends string | undefined = undefined,
>(
  options: DefineEnvSchemaOptions<TServer, TClient, TExtends, TPrefix>,
): EnvSchemaDefinition<CreateEnvResult<TServer, TClient, TExtends>> {
  type Out = CreateEnvResult<TServer, TClient, TExtends>
  const emptyAsUndef = options.emptyStringAsUndefined ?? true
  const { merged, serverKeys, clientKeys, secretKeys } = collectMergedSchemas(options)
  const keys = Object.keys(merged)
  const frozenSecrets = Object.freeze([...secretKeys])

  const meta: EnvMetaRecord = Object.freeze({
    keys,
    serverKeys,
    clientKeys,
    secretKeys,
    schemas: merged,
    explicitSource: undefined,
    emptyStringAsUndefined: emptyAsUndef,
  })

  const def: EnvSchemaDefinition<Out> = {
    "~standard": {
      version: 1,
      vendor: "@hyper/env",
      validate: buildCombinedValidator<Out>(keys, merged, emptyAsUndef),
    },
    get schema(): StandardSchemaV1<unknown, Out> {
      return def
    },
    secrets: frozenSecrets,
    parse(source?: Readonly<Record<string, unknown>>): Out {
      return createEnv({
        ...options,
        ...(source !== undefined && {
          source: source as Readonly<Record<string, string | undefined>>,
        }),
      })
    },
    parseAsync(source?: Readonly<Record<string, unknown>>): Promise<Out> {
      return createEnvAsync({
        ...options,
        ...(source !== undefined && {
          source: source as Readonly<Record<string, string | undefined>>,
        }),
      })
    },
  }

  Object.defineProperty(def, ENV_META, { value: meta, enumerable: false })
  return def
}

/**
 * Bridge a `createEnv()` object into `new Hyper().env(hyperEnv(env))`.
 *
 * Passes both the combined Standard Schema and the full `secrets` list so
 * `@hyper/log` automatically redacts every `secret(...)` field and
 * `hyper env --check` validates the exact same schema.
 */
export function hyperEnv(env: object): {
  readonly schema: StandardSchemaV1
  readonly secrets: readonly string[]
  readonly source?: Record<string, string | undefined>
} {
  const meta = readMeta(env)
  const combinedSchema: StandardSchemaV1 = {
    "~standard": {
      version: 1,
      vendor: "@hyper/env",
      validate: buildCombinedValidator<Record<string, unknown>>(
        meta.keys,
        meta.schemas,
        meta.emptyStringAsUndefined,
      ),
    },
  }

  if (meta.explicitSource !== undefined) {
    return {
      schema: combinedSchema,
      secrets: [...meta.secretKeys],
      source: pickDeclaredSource(meta.explicitSource, meta.keys),
    }
  }

  return {
    schema: combinedSchema,
    secrets: [...meta.secretKeys],
  }
}
