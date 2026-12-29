/**
 * Boot-time environment validation, secret redaction markers, and per-request
 * `AsyncLocalStorage` scoping (`defineEnv`, `useEnv`, `withEnv`).
 */

import { createAsyncStore, readAllEnv } from "@hyper/core/platform"
import type { AsyncStoreLike } from "../platform/types.ts"
import { getRequestContextExtras } from "../runtime/request-extras.ts"
import type { EnvBootResult, HyperPlugin } from "../runtime/plugins.ts"
import { HyperError } from "../security/error.ts"
import {
  type StandardSchemaV1,
  type StandardSchemaV1Result,
  isThenable,
  issuePath,
} from "./standard.ts"

export interface EnvConfig {
  readonly schema?: StandardSchemaV1
  /** Dot-paths treated as secrets and redacted from structured logs. */
  readonly secrets?: readonly string[]
  /** Override env source (defaults to `process.env`). */
  readonly source?: Record<string, unknown>
}

export interface EnvConfigLike {
  readonly schema?: unknown
  readonly secrets?: readonly string[]
  readonly source?: Record<string, unknown>
  readonly "~standard"?: StandardSchemaV1["~standard"]
}

/** Normalize `.env(schema)`, `.env({ schema, secrets })`, or `@hyper/env` `defineEnvSchema()`. */
export function normalizeEnvConfig(cfg: EnvConfigLike): EnvConfig {
  if (cfg !== null && typeof cfg === "object" && "~standard" in cfg) {
    const rec = cfg as StandardSchemaV1 & {
      readonly schema?: StandardSchemaV1
      readonly secrets?: readonly string[]
      readonly source?: Record<string, unknown>
    }
    const schema = rec.schema !== undefined && typeof rec.schema === "object" ? rec.schema : rec
    return {
      schema,
      ...(rec.secrets !== undefined && { secrets: rec.secrets }),
      ...(rec.source !== undefined && { source: rec.source }),
    }
  }
  return cfg as EnvConfig
}

/** Internal plugin name reserved for `defineEnv()` so `testApp()` can override env sources. */
export const ENV_PLUGIN_NAME = "@hyper/core:env" as const

let envStorage: AsyncStoreLike<Record<string, unknown>> | null = null

function getEnvStorage(): AsyncStoreLike<Record<string, unknown>> {
  if (envStorage !== null) return envStorage
  const store = createAsyncStore<Record<string, unknown>>()
  if (store === null) {
    throw new HyperError({
      status: 500,
      message: "AsyncLocalStorage is not available in this runtime.",
      why: "`defineEnv()` / `useEnv()` require `AsyncLocalStorage` (node:async_hooks), which is unavailable on bare Web Standards runtimes.",
      fix: "On Cloudflare Workers, read `ctx.env` in handlers, or enable `nodejs_compat` if you need `useEnv()`.",
    })
  }
  return (envStorage = store)
}

/** Retrieve the parsed environment for the active request scope. */
export function useEnv<T = Record<string, unknown>>(): T {
  const env = envStorage?.getStore()
  if (!env) {
    throw new HyperError({
      status: 500,
      message: "useEnv() called outside a request scope.",
      why: "AsyncLocalStorage has no env; the app is likely not initialized.",
      fix: "Ensure code paths using useEnv() run inside the app.fetch() pipeline.",
    })
  }
  return env as T
}

/** Active request env, or `{}` when no `defineEnv()` plugin is installed. */
export function currentEnv(): Record<string, unknown> {
  return envStorage?.getStore() ?? {}
}

export function withEnv<T>(env: Record<string, unknown>, fn: () => T): T {
  return getEnvStorage().run(env, fn)
}

/** Run `fn` inside `useEnv()` scope when `AsyncLocalStorage` exists; otherwise run `fn` directly. */
export function tryWithEnv<T>(env: Record<string, unknown>, fn: () => T): T {
  const store = envStorage ?? createAsyncStore<Record<string, unknown>>()
  if (store === null) return fn()
  envStorage = store
  return store.run(env, fn)
}

function mergeRequestEnv(
  raw: unknown,
  parsed: Record<string, unknown>,
  secrets: readonly string[] | undefined,
): Record<string, unknown> {
  const merged: Record<string, unknown> =
    raw !== null && typeof raw === "object" ? { ...(raw as Record<string, unknown>) } : {}
  Object.assign(merged, parsed)
  if (secrets?.length) markSecrets(merged, secrets)
  return Object.freeze(merged)
}

/**
 * Create a root-scoped env plugin that validates `config.schema` once at boot,
 * marks `config.secrets`, and binds `useEnv()` / `ctx.env` for every request.
 *
 * @example
 * ```ts
 * app({ routes: [...], plugins: [defineEnv({ schema: envSchema, secrets: ["API_KEY"] })] })
 * ```
 */
export function defineEnv(cfg: EnvConfigLike): HyperPlugin {
  const config = normalizeEnvConfig(cfg)
  const layers = config.schema ? [config.schema] : []
  const wrap = (env: Record<string, unknown>): EnvBootResult => {
    if (config.secrets?.length) markSecrets(env, config.secrets)
    Object.freeze(env)
    return {
      env,
      wrapScope: <T>(fn: () => T): T => (envStorage?.getStore() ? fn() : tryWithEnv(env, fn)),
    }
  }
  const cache = new WeakMap<object, Record<string, unknown>>()
  const resolveRequestEnv = (
    raw: unknown,
  ): Record<string, unknown> | Promise<Record<string, unknown>> => {
    const key = raw !== null && typeof raw === "object" ? (raw as object) : null
    if (key !== null) {
      const hit = cache.get(key)
      if (hit !== undefined) return hit
    }
    const finish = (parsed: Record<string, unknown>): Record<string, unknown> => {
      const merged = mergeRequestEnv(raw, parsed, config.secrets)
      if (key !== null) cache.set(key, merged)
      return merged
    }
    const res = parseEnvSyncOrAsync(
      layers,
      raw !== null && typeof raw === "object" ? (raw as Record<string, unknown>) : {},
    )
    return isThenable<Record<string, unknown>>(res) ? res.then(finish) : finish(res)
  }
  const withResolvedRequestEnv = <T>(
    raw: unknown,
    onResolved: (env: Record<string, unknown>) => T | Promise<T>,
  ): T | Promise<T> => {
    try {
      const parsed = resolveRequestEnv(raw)
      return isThenable<Record<string, unknown>>(parsed)
        ? parsed.then(onResolved, workerEnvError)
        : onResolved(parsed)
    } catch (err) {
      return workerEnvError(err)
    }
  }
  const wrapRequest = (
    req: Request,
    next: () => Response | Promise<Response>,
  ): Response | Promise<Response> => {
    if (config.source !== undefined) return next()
    const extras = getRequestContextExtras(req)
    if (extras?.env === undefined) return next()
    return withResolvedRequestEnv(extras.env, (env) => {
      extras.env = env
      return tryWithEnv(env, next)
    })
  }
  return {
    name: ENV_PLUGIN_NAME,
    scope: "root",
    envConfig: config,
    context(env) {
      return { env }
    },
    loadEnv(req?: Request) {
      const extras =
        config.source === undefined && req !== undefined ? getRequestContextExtras(req) : undefined
      if (extras?.env !== undefined) {
        return withResolvedRequestEnv(extras.env, (env): EnvBootResult => ({ env, wrapRequest }))
      }
      const res = parseEnvSyncOrAsync(layers, config.source)
      const boot = (parsed: Record<string, unknown>): EnvBootResult => ({
        ...wrap(parsed),
        wrapRequest,
      })
      return isThenable<Record<string, unknown>>(res) ? res.then(boot) : boot(res)
    },
  }
}

interface EnvIssue {
  readonly layer: number
  readonly path: string
  readonly message: string
}

function redactValue(message: string, value: unknown): string {
  let out = message.replace(/(received )"[\s\S]*$/i, "$1[redacted]")
  if (typeof value !== "string" || value.length === 0) return out
  out = out.replaceAll(JSON.stringify(value), "[redacted]").replaceAll(`"${value}"`, "[redacted]")
  return value.length >= 4 ? out.replaceAll(value, "[redacted]") : out
}

function parseEnvSyncOrAsync(
  layers: readonly StandardSchemaV1[],
  source: Record<string, unknown> = readAllEnv(),
): Record<string, unknown> | Promise<Record<string, unknown>> {
  if (layers.length === 0) return { ...source }
  const out: Record<string, unknown> = {}
  const issues: EnvIssue[] = []

  const record = (layer: number, result: StandardSchemaV1Result<unknown>): void => {
    if (result.issues?.length) {
      for (const issue of result.issues) {
        const path = issuePath(issue)
        issues.push({
          layer,
          path: path.join(".") || "(root)",
          message: redactValue(String(issue.message), source[path[0] ?? ""]),
        })
      }
      return
    }
    if ("value" in result && result.value && typeof result.value === "object") {
      Object.assign(out, result.value)
    }
  }

  const step = (start: number): Record<string, unknown> | Promise<Record<string, unknown>> => {
    for (let i = start; i < layers.length; i++) {
      const res = layers[i]!["~standard"].validate(source)
      if (isThenable<StandardSchemaV1Result<unknown>>(res)) {
        return Promise.resolve(res).then((resolved) => {
          record(i, resolved)
          return step(i + 1)
        })
      }
      record(i, res)
    }
    if (issues.length > 0) throw new EnvParseError(issues)
    return out
  }

  return step(0)
}

/** Parse layered env schemas against `source` once at boot; throws `EnvParseError` on failure. */
export async function parseEnv(
  layers: readonly StandardSchemaV1[],
  source: Record<string, unknown> = readAllEnv(),
): Promise<Record<string, unknown>> {
  return parseEnvSyncOrAsync(layers, source)
}

export class EnvParseError extends Error {
  readonly issues: readonly EnvIssue[]

  constructor(issues: readonly EnvIssue[]) {
    super(
      `Environment did not match declared schema:\n${issues.map((i) => `  layer ${i.layer} ${i.path}: ${i.message}`).join("\n")}`,
    )
    this.name = "EnvParseError"
    this.issues = issues
  }
}

function workerEnvError(err: unknown): never {
  if (err instanceof EnvParseError) {
    console.error("hyper: worker environment validation failed", err)
    throw new HyperError({
      status: 500,
      message: "Worker environment validation failed.",
      fix: "Verify your wrangler.toml vars, bindings, and wrangler secret values.",
      cause: err,
    })
  }
  throw err
}

export const SECRET_PATHS: unique symbol = Symbol.for("@hyper/core/secret-paths")

export function markSecrets<T extends object>(env: T, paths: readonly string[]): T {
  return Object.defineProperty(env, SECRET_PATHS, {
    value: Object.freeze([...paths]),
    enumerable: false,
  })
}

export function getSecretPaths(env: object): readonly string[] | undefined {
  return (env as Record<PropertyKey, readonly string[] | undefined>)[SECRET_PATHS]
}

/** Tag a Standard Schema field as a secret value for downstream tooling. */
export function secret<T>(schema: T): T & { __hyperSecret: true } {
  return schema as T & { __hyperSecret: true }
}
