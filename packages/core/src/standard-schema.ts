/**
 * Standard Schema adapter.
 *
 * Hyper does not depend on any specific validation library; we accept
 * anything implementing the `~standard` contract.
 *
 * Spec: https://github.com/standard-schema/standard-schema
 */

export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly "~standard": StandardSchemaV1Props<Input, Output>
}

export interface StandardSchemaV1Props<Input, Output> {
  readonly version: 1
  readonly vendor: string
  readonly validate: (
    value: unknown,
  ) => StandardSchemaV1Result<Output> | Promise<StandardSchemaV1Result<Output>>
  readonly types?: StandardSchemaV1Types<Input, Output> | undefined
}

export interface StandardSchemaV1Types<Input, Output> {
  readonly input: Input
  readonly output: Output
}

export type StandardSchemaV1Result<Output> =
  StandardSchemaV1SuccessResult<Output> | StandardSchemaV1FailureResult

export interface StandardSchemaV1SuccessResult<Output> {
  readonly value: Output
  readonly issues?: undefined
}

export interface StandardSchemaV1FailureResult {
  readonly issues: readonly StandardSchemaV1Issue[]
}

export interface StandardSchemaV1Issue {
  readonly message: string
  readonly path?: readonly (PropertyKey | StandardSchemaV1PathSegment)[] | undefined
}

export interface StandardSchemaV1PathSegment {
  readonly key: PropertyKey
}

/** Path segments may be plain keys (Zod) or `{ key }` objects (Valibot). */
export function issuePath(issue: StandardSchemaV1Issue): string[] {
  const path = issue.path
  if (path === undefined) return []
  const out: string[] = []
  for (let i = 0; i < path.length; i++) {
    const seg = path[i]!
    out.push(String(typeof seg === "object" ? seg.key : seg))
  }
  return out
}

/** Fast thenable check — avoids Promise allocation on sync validators. */
export function isThenable<T = unknown>(v: unknown): v is PromiseLike<T> {
  return (
    v !== null &&
    (typeof v === "object" || typeof v === "function") &&
    typeof (v as { then?: unknown }).then === "function"
  )
}

/**
 * Sync-first Standard Schema validation. Returns `O` synchronously when
 * the validator is synchronous (Zod, Valibot, ArkType, TypeBox), avoiding
 * a Promise allocation + microtask hop on the hot path.
 */
export function parseStandardSync<I, O>(
  schema: StandardSchemaV1<I, O>,
  value: unknown,
): O | Promise<O> {
  const result = schema["~standard"].validate(value)
  if (isThenable<StandardSchemaV1Result<O>>(result)) {
    return Promise.resolve(result).then(unwrapStandardResult)
  }
  return unwrapStandardResult(result)
}

function unwrapStandardResult<O>(result: StandardSchemaV1Result<O>): O {
  if (result.issues && result.issues.length > 0) {
    throw new SchemaValidationError(result.issues)
  }
  return (result as StandardSchemaV1SuccessResult<O>).value
}

/**
 * Validate a parsed query string. `?tag=a` could be a single value or a list with one item, and
 * only the schema knows which, so a string it refuses is tried again as a list.
 */
export function parseQuery<O>(
  std: StandardSchemaV1Props<unknown, O>,
  query: Record<string, string | string[]>,
): O | Promise<O> {
  const result = std.validate(query)
  if (isThenable<StandardSchemaV1Result<O>>(result)) {
    return Promise.resolve(result).then(async (r) =>
      unwrapStandardResult(await retryAsLists(std, query, r)),
    )
  }
  if (result.issues === undefined || result.issues.length === 0) return unwrapStandardResult(result)
  const retried = retryAsLists(std, query, result)
  return isThenable<StandardSchemaV1Result<O>>(retried)
    ? Promise.resolve(retried).then(unwrapStandardResult)
    : unwrapStandardResult(retried)
}

function retryAsLists<O>(
  std: StandardSchemaV1Props<unknown, O>,
  query: Record<string, string | string[]>,
  first: StandardSchemaV1Result<O>,
): StandardSchemaV1Result<O> | Promise<StandardSchemaV1Result<O>> {
  if (first.issues === undefined || first.issues.length === 0) return first
  const lists: Record<string, string | string[]> = { ...query }
  let changed = false
  for (const issue of first.issues) {
    const key = issuePath(issue)[0]
    if (key === undefined || !Object.hasOwn(query, key)) continue
    const value = query[key]!
    if (typeof value !== "string") continue
    lists[key] = [value]
    changed = true
  }
  if (!changed) return first
  // The first issues describe what the client sent, so they're the ones to report.
  const pick = (r: StandardSchemaV1Result<O>): StandardSchemaV1Result<O> =>
    r.issues !== undefined && r.issues.length > 0 ? first : r
  const second = std.validate(lists)
  return isThenable<StandardSchemaV1Result<O>>(second)
    ? Promise.resolve(second).then(pick)
    : pick(second)
}

/**
 * Run a Standard Schema against `value`. Returns the parsed value or
 * throws a `SchemaValidationError` with the issues attached so the
 * error mapper can project to a 400 with why/fix.
 */
export async function parseStandard<I, O>(
  schema: StandardSchemaV1<I, O>,
  value: unknown,
): Promise<O> {
  const result = await schema["~standard"].validate(value)
  return unwrapStandardResult(result)
}

/**
 * Non-throwing Standard Schema validation — returns the raw StandardSchemaV1Result
 * so callers like `parseEnv` can collect issues without catching `unknown`.
 */
export async function validateStandard<I, O>(
  schema: StandardSchemaV1<I, O>,
  value: unknown,
): Promise<StandardSchemaV1Result<O>> {
  return await schema["~standard"].validate(value)
}

export class SchemaValidationError extends Error {
  readonly issues: readonly StandardSchemaV1Issue[]
  constructor(issues: readonly StandardSchemaV1Issue[]) {
    const parts: string[] = []
    for (let i = 0; i < issues.length; i++) {
      const issue = issues[i]!
      parts.push(`${issuePath(issue).join(".") || "(root)"}: ${String(issue.message)}`)
    }
    super(parts.join("; "))
    this.name = "SchemaValidationError"
    this.issues = issues
  }
}

/** Narrowing guard. */
export function isStandardSchema(x: unknown): x is StandardSchemaV1 {
  return (
    typeof x === "object" &&
    x !== null &&
    "~standard" in x &&
    typeof (x as { "~standard": unknown })["~standard"] === "object"
  )
}
