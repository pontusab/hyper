/**
 * Boot-time environment validation, secret redaction markers, and per-request
 * `AsyncLocalStorage` scoping (`defineEnv`, `useEnv`, `withEnv`).
 */

import { AsyncLocalStorage } from "node:async_hooks"
import type { HyperPlugin } from "../runtime/plugins.ts"
import { HyperError } from "../security/error.ts"
import {
  type StandardSchemaV1,
  type StandardSchemaV1SuccessResult,
  issuePath,
  validateStandard,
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

let envStorage: AsyncLocalStorage<Record<string, unknown>> | null = null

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
  return (envStorage ??= new AsyncLocalStorage()).run(env, fn)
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
  return {
    name: ENV_PLUGIN_NAME,
    scope: "root",
    envConfig: config,
    async loadEnv() {
      const env = await parseEnv(
        config.schema ? [config.schema as StandardSchemaV1] : [],
        config.source,
      )
      if (config.secrets?.length) markSecrets(env, config.secrets)
      return {
        env,
        wrapScope: <T>(fn: () => T): T => withEnv(env, fn),
      }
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

/** Parse layered env schemas against `source` once at boot; throws `EnvParseError` on failure. */
export async function parseEnv(
  layers: readonly StandardSchemaV1[],
  source: Record<string, string | undefined> = process.env,
): Promise<Record<string, unknown>> {
  if (layers.length === 0) return { ...source }
  const out: Record<string, unknown> = {}
  const allIssues: EnvIssue[] = []
  for (let i = 0; i < layers.length; i++) {
    const result = await validateStandard(layers[i]!, source)
    if (result.issues?.length) {
      for (const issue of result.issues) {
        const path = issuePath(issue)
        allIssues.push({
          layer: i,
          path: path.join(".") || "(root)",
          message: redactValue(String(issue.message), source[path[0] ?? ""]),
        })
      }
    } else {
      const parsed = (result as StandardSchemaV1SuccessResult<unknown>).value
      if (parsed && typeof parsed === "object") Object.assign(out, parsed)
    }
  }
  if (allIssues.length > 0) throw new EnvParseError(allIssues)
  return out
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
