/**
 * Environment configuration — layered & parsed once at boot.
 *
 * - `app({ env: schema })` for global, plus `.env(schema)` on group/route.
 * - Layers merge by intersection: the handler sees the union of all
 *   declared fields with narrowed types.
 * - Parse errors throw at boot with a `why`/`fix` shape listing every
 *   field that failed (agents fix all of them in one edit).
 * - Secret marking: paths matching the provided `secret` paths are
 *   redacted by `@hyper/log` and never echoed to error responses.
 * - `useEnv()` via AsyncLocalStorage for deep code.
 */

import { AsyncLocalStorage } from "node:async_hooks"
import { HyperError } from "./error.ts"
import {
  type StandardSchemaV1,
  type StandardSchemaV1SuccessResult,
  issuePath,
  validateStandard,
} from "./standard-schema.ts"

export interface EnvConfig {
  readonly schema?: StandardSchemaV1
  /** Dot-paths that should be treated as secret (auto-redacted). */
  readonly secrets?: readonly string[]
  /** Source env (defaults to process.env). */
  readonly source?: Record<string, string | undefined>
}

let envStorage: AsyncLocalStorage<Record<string, unknown>> | null = null

/** Retrieve the current request's env (runs inside an async scope). */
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

/** Current request's env, or `{}` when no env schema is active. */
export function currentEnv(): Record<string, unknown> {
  return envStorage?.getStore() ?? {}
}

export function withEnv<T>(env: Record<string, unknown>, fn: () => T): T {
  if (envStorage === null) envStorage = new AsyncLocalStorage<Record<string, unknown>>()
  return envStorage.run(env, fn)
}

class EnvIssue {
  readonly layer: number
  readonly path: string
  readonly message: string
  constructor(layer: number, path: string, message: string) {
    this.layer = layer
    this.path = path
    this.message = message
  }
}

/**
 * Some validators quote the rejected value (`Invalid URL: Received "postgres://…"`).
 * This error reaches logs and the HTTP 500 body, so the value must not be in it,
 * whether or not the variable is listed in `secrets`.
 */
function redactValue(message: string, value: string | undefined): string {
  let out = message.replace(/(received )"[\s\S]*$/i, "$1[redacted]")
  if (value === undefined || value === "") return out
  out = out.replaceAll(JSON.stringify(value), "[redacted]").replaceAll(`"${value}"`, "[redacted]")
  // Replacing very short values unquoted would garble the rest of the message.
  return value.length >= 4 ? out.replaceAll(value, "[redacted]") : out
}

/**
 * Parse a collection of layer-schemas against `source` once at boot.
 * Returns the merged typed env. Throws `EnvParseError` with a per-field
 * breakdown on failure.
 */
export async function parseEnv(
  layers: readonly StandardSchemaV1[],
  source: Record<string, string | undefined> = process.env,
): Promise<Record<string, unknown>> {
  if (layers.length === 0) return { ...source }
  const out: Record<string, unknown> = {}
  const allIssues: EnvIssue[] = []
  for (let i = 0; i < layers.length; i++) {
    const schema = layers[i]!
    const result = await validateStandard(schema, source)
    if (result.issues !== undefined && result.issues.length > 0) {
      const list = result.issues
      for (let j = 0; j < list.length; j++) {
        const issue = list[j]!
        const path = issuePath(issue)
        const message = redactValue(String(issue.message), source[path[0] ?? ""])
        allIssues.push(new EnvIssue(i, path.join(".") || "(root)", message))
      }
    } else {
      const parsed = (result as StandardSchemaV1SuccessResult<unknown>).value as Record<
        string,
        unknown
      >
      if (parsed !== null && typeof parsed === "object") {
        const keys = Object.keys(parsed)
        for (let k = 0; k < keys.length; k++) {
          const key = keys[k]!
          out[key] = parsed[key]
        }
      }
    }
  }
  if (allIssues.length > 0) throw new EnvParseError(allIssues)
  return out
}

export class EnvParseError extends Error {
  readonly issues: readonly EnvIssue[]
  constructor(issues: readonly EnvIssue[]) {
    const lines = issues.map((i) => `  layer ${i.layer} ${i.path}: ${i.message}`).join("\n")
    super(`Environment did not match declared schema:\n${lines}`)
    this.name = "EnvParseError"
    this.issues = issues
  }
}

/**
 * Mark secret paths on an env object in-place for @hyper/log consumers.
 * A non-enumerable symbol keyed off the env carries the list.
 */
export const SECRET_PATHS: unique symbol = Symbol.for("@hyper/core/secret-paths")

export function markSecrets<T extends object>(env: T, paths: readonly string[]): T {
  Object.defineProperty(env, SECRET_PATHS, {
    value: Object.freeze([...paths]),
    enumerable: false,
  })
  return env
}

export function getSecretPaths(env: object): readonly string[] | undefined {
  const paths = (env as Record<PropertyKey, unknown>)[SECRET_PATHS]
  if (!paths) return undefined
  return paths as readonly string[]
}

/** Helper: wrap a Standard Schema field with a marker string. */
export function secret<T>(schema: T): T & { __hyperSecret: true } {
  return schema as T & { __hyperSecret: true }
}
