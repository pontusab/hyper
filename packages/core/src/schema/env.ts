/**
 * Boot-time environment validation, secret redaction markers, and per-request
 * `AsyncLocalStorage` scoping (`defineEnv`, `useEnv`, `withEnv`).
 */

import { createAsyncStore, readAllEnv } from "@hyper/core/platform"
import type { AsyncStoreLike } from "../platform/types.ts"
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
  readonly source?: Record<string, string | undefined>
}

export interface EnvConfigLike {
  readonly schema?: unknown
  readonly secrets?: readonly string[]
  readonly source?: Record<string, string | undefined>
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
      fix: "On Cloudflare Workers, either enable `nodejs_compat` in wrangler.toml or use `cloudflare.env(schema)` / `ctx.cf.env` from `@hyper/core/cloudflare`.",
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

/**
 * Create a root-scoped env plugin that validates `config.schema` once at boot,
 * marks `config.secrets`, and binds `useEnv()` for every request.
 *
 * @example
 * ```ts
 * app({ routes: [...], plugins: [defineEnv({ schema: envSchema, secrets: ["API_KEY"] })] })
 * ```
 */
export function defineEnv(config: EnvConfigLike): HyperPlugin {
  const wrap = (env: Record<string, unknown>): EnvBootResult => {
    if (config.secrets?.length) markSecrets(env, config.secrets)
    return { env, wrapScope: <T>(fn: () => T): T => withEnv(env, fn) }
  }
  return {
    name: ENV_PLUGIN_NAME,
    scope: "root",
    envConfig: config,
    loadEnv() {
      const res = parseEnvSyncOrAsync(
        config.schema ? [config.schema as StandardSchemaV1] : [],
        config.source,
      )
      return isThenable<Record<string, unknown>>(res) ? res.then(wrap) : wrap(res)
    },
  }
}

interface EnvIssue {
  readonly layer: number
  readonly path: string
  readonly message: string
}

function redactValue(message: string, value: string | undefined): string {
  let out = message.replace(/(received )"[\s\S]*$/i, "$1[redacted]")
  if (!value) return out
  out = out.replaceAll(JSON.stringify(value), "[redacted]").replaceAll(`"${value}"`, "[redacted]")
  return value.length >= 4 ? out.replaceAll(value, "[redacted]") : out
}

function parseEnvSyncOrAsync(
  layers: readonly StandardSchemaV1[],
  source: Record<string, string | undefined> = readAllEnv(),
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
  source: Record<string, string | undefined> = readAllEnv(),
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
