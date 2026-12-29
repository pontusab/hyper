/**
 * Internal non-enumerable body hint shared exclusively between `platform/node.ts`
 * and `adapters/node.ts` so `node.serve()` can flush Hyper-constructed text/JSON
 * `Response` payloads synchronously without a `ReadableStream` round-trip.
 *
 * Zero bytes in Bun and Cloudflare `workerd` bundles.
 */

const NODE_RAW_BODY: unique symbol = Symbol("hyper.node.rawBody")

interface TaggedResponse extends Response {
  [NODE_RAW_BODY]?: string
}

/** Attach the already-serialized UTF-8 string payload as a non-enumerable symbol. */
export function tagNodeRawBody(res: Response, body: string): Response {
  ;(res as TaggedResponse)[NODE_RAW_BODY] = body
  return res
}

/** Read the raw body hint when the response body has not been consumed or replaced. */
export function readNodeRawBody(res: Response): string | undefined {
  if (res.bodyUsed) return undefined
  return (res as TaggedResponse)[NODE_RAW_BODY]
}
