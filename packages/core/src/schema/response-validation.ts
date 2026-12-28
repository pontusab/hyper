/**
 * Composable `validateResponses()` plugin — validates and sanitizes handler outputs
 * against declared `route.responses` Standard Schemas with 0 B cost when unused.
 */

import { copyHeadersSafe } from "../http/response.ts"
import type { HyperPlugin } from "../runtime/plugins.ts"
import { HyperError } from "../security/error.ts"
import type { HandlerReturn, Route } from "../types.ts"
import { type StandardSchemaV1, issuePath } from "./standard.ts"

export interface ValidateResponsesOptions {
  /**
   * `"throw"` (default) fails closed with a generic 500 when a response violates its schema.
   * `"log"` logs the mismatch to stderr and still delivers the response.
   */
  readonly mode?: "throw" | "log"
}

function isJsonContentType(ct: string | null): boolean {
  if (ct === null) return false
  const semi = ct.indexOf(";")
  const mime = (semi < 0 ? ct : ct.slice(0, semi)).trim().toLowerCase()
  return mime === "application/json" || mime.endsWith("+json")
}

interface ValidationIssueSummary {
  readonly path: readonly string[]
  readonly message: string
}

function failValidation(
  mode: "throw" | "log",
  route: Route,
  status: number,
  issues: readonly ValidationIssueSummary[],
): void {
  // Never log the raw response payload so accidental PII/secrets don't spill to stderr.
  console.error(`hyper: response validation failed for ${route.method} ${route.path} (${status})`, {
    issues,
  })
  if (mode === "throw") {
    throw new HyperError({
      status: 500,
      code: "response_validation_failed",
      message: "Internal Server Error",
    })
  }
}

async function validateAgainstSchema(
  schema: StandardSchemaV1,
  value: unknown,
): Promise<
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly issues: readonly ValidationIssueSummary[] }
> {
  const result = await schema["~standard"].validate(value)
  if (result.issues && result.issues.length > 0) {
    return {
      ok: false,
      issues: result.issues.map((i) => ({ path: issuePath(i), message: i.message })),
    }
  }
  return { ok: true, value: (result as { readonly value: unknown }).value }
}

/**
 * Validate handler responses at runtime against each route's `.responses({ [status]: schema })`
 * declarations. Validated outputs replace the response payload so schemas that strip unknown
 * keys (such as Zod's default `z.object(...)`) prevent accidental field leaks.
 */
export function validateResponses(options: ValidateResponsesOptions = {}): HyperPlugin {
  const mode = options.mode ?? "throw"

  return {
    name: "@hyper/core:validate-responses",
    scope: "scoped",
    transformRoute(route: Route): Route {
      const responses = route.responses
      const throwsMap = route.throws
      const hasResponses = responses !== undefined && Object.keys(responses).length > 0
      const hasThrows = throwsMap !== undefined && Object.keys(throwsMap).length > 0
      if (!hasResponses && !hasThrows) return route

      const origHandler = route.handler
      const { staticResponse: _dropped, ...rest } = route

      return {
        ...rest,
        kind: "fn",
        handler: async (ictx) => {
          const out = await origHandler(ictx)

          if (out instanceof Response) {
            if (out.status === 204 || out.status === 304 || ictx.req.method === "HEAD") return out
            const schema = responses?.[out.status] ?? throwsMap?.[out.status]
            if (!schema) return out
            if (!isJsonContentType(out.headers.get("content-type"))) return out

            let parsed: unknown
            try {
              parsed = await out.clone().json()
            } catch {
              failValidation(mode, route, out.status, [
                { path: [], message: "Response body is not valid JSON." },
              ])
              return out
            }

            const checked = await validateAgainstSchema(schema, parsed)
            if (!checked.ok) {
              failValidation(mode, route, out.status, checked.issues)
              return out
            }

            const headers = new Headers()
            copyHeadersSafe(out.headers, headers)
            headers.delete("content-length")
            return new Response(JSON.stringify(checked.value), {
              status: out.status,
              statusText: out.statusText,
              headers,
            })
          }

          // Skip streaming and file objects — only JSON-serializable returns are schema-checked.
          if (
            out !== null &&
            typeof out === "object" &&
            (out instanceof ReadableStream ||
              out instanceof Blob ||
              typeof (out as { stream?: unknown }).stream === "function")
          ) {
            return out
          }

          const status = out === undefined || out === null ? 204 : 200
          const schema = responses?.[status]
          if (!schema) return out

          const checked = await validateAgainstSchema(schema, out)
          if (!checked.ok) {
            failValidation(mode, route, status, checked.issues)
            return out
          }
          return checked.value as HandlerReturn
        },
      }
    },
  }
}
