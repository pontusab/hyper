/**
 * AI SDK wrapper — emits one event per generateText/streamText call with
 * token counts, model, and latency. The prompt and the answer aren't logged.
 *
 * Usage:
 *   const wrappedModel = wrapAiModel(openai("gpt-4o-mini"), () => ctx.log)
 *
 * We stay deliberately structural: we don't import `ai` to keep peer deps
 * optional. Users pass their model-like object; we proxy the `doGenerate`
 * / `doStream` calls.
 */

import type { LogBuilder } from "./types.ts"

type GetLog = () => LogBuilder | undefined

interface AiModelLike {
  readonly modelId?: string
  readonly provider?: string
  doGenerate?: (...args: any[]) => Promise<any>
  doStream?: (...args: any[]) => Promise<any>
}

type Tokens = number | { readonly total?: number }

/** AI SDK 4 says `promptTokens`, later versions `inputTokens`, as an object since 6. */
interface Usage {
  readonly promptTokens?: number
  readonly completionTokens?: number
  readonly inputTokens?: Tokens
  readonly outputTokens?: Tokens
}

const count = (t: Tokens | undefined): number | undefined => (typeof t === "object" ? t.total : t)

/** Passes the stream through and reports once, when it ends. Usage is in the `finish` part. */
function onUsage(record: (usage: Usage | undefined) => void): TransformStream {
  let usage: Usage | undefined
  return new TransformStream({
    transform(part, controller) {
      if (part?.type === "finish") usage = part.usage
      controller.enqueue(part)
    },
    flush: () => record(usage),
  })
}

export function wrapAiModel<M extends AiModelLike>(model: M, getLog: GetLog): M {
  const base = {
    provider: model.provider,
    modelId: model.modelId,
  }

  const wrap = (fn: (...a: any[]) => Promise<any>, kind: "generate" | "stream") => {
    return async (...args: any[]) => {
      const start = performance.now()
      const log = getLog()
      try {
        const out = await fn.apply(model, args)
        const record = (usage: Usage | undefined): void =>
          log
            ?.child("ai")
            .set({
              ...base,
              kind,
              took_ms: performance.now() - start,
              prompt_tokens: count(usage?.inputTokens ?? usage?.promptTokens),
              completion_tokens: count(usage?.outputTokens ?? usage?.completionTokens),
            })
            .finish()
        if (out?.stream instanceof ReadableStream) {
          return { ...out, stream: out.stream.pipeThrough(onUsage(record)) }
        }
        record(out?.usage)
        return out
      } catch (e) {
        log
          ?.child("ai")
          .set({
            ...base,
            kind,
            took_ms: performance.now() - start,
            err: String(e),
          })
          .level("error")
          .finish()
        throw e
      }
    }
  }

  return new Proxy(model, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target)
      if (prop === "doGenerate" && typeof v === "function") {
        return wrap(v as (...a: any[]) => Promise<any>, "generate")
      }
      if (prop === "doStream" && typeof v === "function") {
        return wrap(v as (...a: any[]) => Promise<any>, "stream")
      }
      return v
    },
  })
}
