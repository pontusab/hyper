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

type Tokens = number | { readonly total?: number }

/** AI SDK 4 says `promptTokens`, later versions `inputTokens`, as an object since 6. */
interface Usage {
  readonly promptTokens?: number
  readonly completionTokens?: number
  readonly inputTokens?: Tokens
  readonly outputTokens?: Tokens
}

interface AiResultLike {
  readonly usage?: Usage
  readonly stream?: unknown
}

interface AiModelLike {
  readonly modelId?: string
  readonly provider?: string
  doGenerate?: (...args: never[]) => Promise<unknown>
  doStream?: (...args: never[]) => Promise<unknown>
}

const count = (t: Tokens | undefined): number | undefined => (typeof t === "object" ? t.total : t)

/** Wraps a stream so completion, mid-stream errors, and consumer cancels all emit exactly once. */
function wrapAiStream<T>(
  source: ReadableStream<T>,
  onDone: (usage: Usage | undefined, err?: unknown) => void,
): ReadableStream<T> {
  const reader = source.getReader()
  let usage: Usage | undefined
  let recorded = false

  const finish = (err?: unknown): void => {
    if (recorded) return
    recorded = true
    onDone(usage, err)
  }

  return new ReadableStream<T>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          finish()
          controller.close()
          return
        }
        if (
          typeof value === "object" &&
          value !== null &&
          (value as { readonly type?: unknown }).type === "finish"
        ) {
          usage = (value as { readonly usage?: Usage }).usage
        }
        controller.enqueue(value)
      } catch (err) {
        finish(err)
        controller.error(err)
      }
    },
    async cancel(reason) {
      finish()
      await reader.cancel(reason)
    },
  })
}

export function wrapAiModel<M extends AiModelLike>(model: M, getLog: GetLog): M {
  const base = {
    provider: model.provider,
    modelId: model.modelId,
  }

  const wrap = (fn: (...a: unknown[]) => Promise<unknown>, kind: "generate" | "stream") => {
    return async (...args: unknown[]): Promise<unknown> => {
      const start = performance.now()
      const log = getLog()
      const record = (usage: Usage | undefined, err?: unknown): void => {
        const event = log?.child("ai").set({
          ...base,
          kind,
          took_ms: performance.now() - start,
          prompt_tokens: count(usage?.inputTokens ?? usage?.promptTokens),
          completion_tokens: count(usage?.outputTokens ?? usage?.completionTokens),
          ...(err !== undefined ? { err: String(err) } : {}),
        })
        if (err !== undefined) event?.level("error")
        event?.finish()
      }

      try {
        const out = (await fn.apply(model, args)) as AiResultLike | null | undefined
        if (out && out.stream instanceof ReadableStream && !out.stream.locked) {
          return { ...out, stream: wrapAiStream(out.stream, record) }
        }
        record(out?.usage)
        return out
      } catch (e) {
        record(undefined, e)
        throw e
      }
    }
  }

  return new Proxy(model, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target)
      if (prop === "doGenerate" && typeof v === "function") {
        return wrap(v as (...a: unknown[]) => Promise<unknown>, "generate")
      }
      if (prop === "doStream" && typeof v === "function") {
        return wrap(v as (...a: unknown[]) => Promise<unknown>, "stream")
      }
      return typeof v === "function" ? v.bind(target) : v
    },
  })
}
