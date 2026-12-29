/**
 * Standard Schema v1 validation runner (`~standard` contract).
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

/** Normalize issue path segments across libraries (plain keys in Zod, `{ key }` in Valibot). */
export const issuePath = (issue: StandardSchemaV1Issue): string[] =>
  issue.path ? issue.path.map((s) => String(typeof s === "object" ? s.key : s)) : []

/** Fast thenable check avoiding Promise allocation on synchronous handlers and validators. */
export const isThenable = <T = unknown>(v: unknown): v is PromiseLike<T> =>
  v !== null &&
  (typeof v === "object" || typeof v === "function") &&
  typeof (v as { then?: unknown }).then === "function"

const unwrap = <O>(result: StandardSchemaV1Result<O>): O => {
  if (result.issues?.length) throw new SchemaValidationError(result.issues)
  return (result as StandardSchemaV1SuccessResult<O>).value
}

/** Sync-first Standard Schema validation. */
export function parseStandardSync<I, O>(
  schema: StandardSchemaV1<I, O>,
  value: unknown,
): O | Promise<O> {
  const r = schema["~standard"].validate(value)
  return isThenable<StandardSchemaV1Result<O>>(r) ? Promise.resolve(r).then(unwrap) : unwrap(r)
}

function finishQueryValidation<O>(
  std: StandardSchemaV1Props<unknown, O>,
  query: Record<string, string | string[]>,
  first: StandardSchemaV1Result<O>,
): O | Promise<O> {
  if (!first.issues?.length) return unwrap(first)
  const lists: Record<string, string | string[]> = { ...query }
  let changed = false
  for (const issue of first.issues) {
    const key = issuePath(issue)[0]
    if (key !== undefined && Object.hasOwn(query, key) && typeof query[key] === "string") {
      lists[key] = [query[key]!]
      changed = true
    }
  }
  if (!changed) return unwrap(first)
  const second = std.validate(lists)
  return isThenable<StandardSchemaV1Result<O>>(second)
    ? Promise.resolve(second).then((res) => unwrap(res.issues?.length ? first : res))
    : unwrap(second.issues?.length ? first : second)
}

/** Sync-first query validation; retries failed single-string keys as 1-element lists for array schemas. */
export function parseQuerySync<O>(
  std: StandardSchemaV1Props<unknown, O>,
  query: Record<string, string | string[]>,
): O | Promise<O> {
  const first = std.validate(query)
  return isThenable<StandardSchemaV1Result<O>>(first)
    ? Promise.resolve(first).then((res) => finishQueryValidation(std, query, res))
    : finishQueryValidation(std, query, first)
}

export async function parseStandard<I, O>(
  schema: StandardSchemaV1<I, O>,
  value: unknown,
): Promise<O> {
  return unwrap(await schema["~standard"].validate(value))
}

export async function validateStandard<I, O>(
  schema: StandardSchemaV1<I, O>,
  value: unknown,
): Promise<StandardSchemaV1Result<O>> {
  return await schema["~standard"].validate(value)
}

export function isStandardSchema(value: unknown): value is StandardSchemaV1 {
  const std = (value as { "~standard"?: { version?: unknown; validate?: unknown } } | null)?.[
    "~standard"
  ]
  return std?.version === 1 && typeof std.validate === "function"
}

export class SchemaValidationError extends Error {
  readonly issues: readonly StandardSchemaV1Issue[]
  readonly status: number

  constructor(issues: readonly StandardSchemaV1Issue[], status = 400) {
    super(issues.map((i) => `${issuePath(i).join(".") || "(root)"}: ${i.message}`).join("; "))
    this.name = "SchemaValidationError"
    this.issues = issues
    this.status = status
  }
}
