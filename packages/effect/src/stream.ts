/**
 * Effect `Stream` → HTTP streaming & Server-Sent Events responses.
 *
 * Both helpers return an `Effect.Effect<Response, never, R>` that captures
 * the active Effect `Context<R>` (so the stream can use services from your
 * Layers!) and automatically interrupts the underlying Effect fiber when
 * the HTTP client disconnects or cancels the stream.
 */

import { Cause, Context, Effect, Exit, Option, Stream } from "effect"
import { HyperRequest } from "./services.ts"

const UTF8_ENCODER = new TextEncoder()

/** One Server-Sent Event payload emitted by `effectSse()`. */
export interface EffectSseEvent<T = unknown> {
  readonly data: T
  readonly event?: string | undefined
  readonly id?: string | undefined
  readonly retry?: number | undefined
}

function runStreamToReadable<A, E, R>(
  source: Stream.Stream<A, E, R>,
  ctx: Context.Context<R>,
  encode: (value: A) => Uint8Array,
): ReadableStream<Uint8Array> {
  let cleanup: (() => void) | undefined

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const reqOpt = Context.getOption(ctx as Context.Context<never>, HyperRequest)
      const signal = Option.isSome(reqOpt) ? reqOpt.value.signal : undefined
      if (signal?.aborted) {
        try {
          controller.close()
        } catch {
          // Already closed.
        }
        return
      }

      const program = Stream.runForEach(source, (item) =>
        Effect.sync(() => {
          controller.enqueue(encode(item))
        }),
      )
      const fiber = Effect.runForkWith(ctx)(program)

      const onAbort = (): void => {
        fiber.interruptUnsafe()
        try {
          controller.close()
        } catch {
          // Already closed/cancelled.
        }
      }
      if (signal !== undefined) {
        signal.addEventListener("abort", onAbort, { once: true })
      }

      cleanup = () => {
        if (signal !== undefined) {
          signal.removeEventListener("abort", onAbort)
        }
        fiber.interruptUnsafe()
      }

      fiber.addObserver((exit) => {
        if (signal !== undefined) {
          signal.removeEventListener("abort", onAbort)
        }
        cleanup = undefined
        if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
          try {
            controller.close()
          } catch {
            // Stream already closed/cancelled by consumer.
          }
        } else {
          try {
            controller.error(Cause.squash(exit.cause))
          } catch {
            // Stream already closed/cancelled by consumer.
          }
        }
      })
    },
    cancel() {
      cleanup?.()
      cleanup = undefined
    },
  })
}

/**
 * Convert an Effect `Stream<string | Uint8Array, E, R>` into a streaming HTTP
 * `Response`. Automatically interrupts the stream fiber if the client cancels
 * or `req.signal` aborts.
 */
export function effectStream<E, R>(
  source: Stream.Stream<string | Uint8Array, E, R>,
  init?: ResponseInit,
): Effect.Effect<Response, never, R> {
  return Effect.map(Effect.context<R>(), (ctx: Context.Context<R>) => {
    const readable = runStreamToReadable(source, ctx, (chunk) =>
      typeof chunk === "string" ? UTF8_ENCODER.encode(chunk) : chunk,
    )
    return new Response(readable, { ...init, status: init?.status ?? 200 })
  })
}

/**
 * Convert an Effect `Stream<EffectSseEvent, E, R>` into a Server-Sent Events
 * (`text/event-stream`) HTTP `Response`. Automatically interrupts the stream
 * fiber on client disconnect or `req.signal` abort.
 */
export function effectSse<E, R>(
  source: Stream.Stream<EffectSseEvent<unknown>, E, R>,
  init?: ResponseInit,
): Effect.Effect<Response, never, R> {
  return Effect.map(Effect.context<R>(), (ctx: Context.Context<R>) => {
    const readable = runStreamToReadable(source, ctx, (ev) => {
      let chunk = ""
      if (ev.id !== undefined) chunk += `id: ${ev.id}\n`
      if (ev.event !== undefined) chunk += `event: ${ev.event}\n`
      if (ev.retry !== undefined) chunk += `retry: ${ev.retry}\n`
      const raw = typeof ev.data === "string" ? ev.data : JSON.stringify(ev.data)
      const lines = raw.split("\n")
      for (let i = 0; i < lines.length; i++) {
        chunk += `data: ${lines[i]!}\n`
      }
      chunk += "\n"
      return UTF8_ENCODER.encode(chunk)
    })

    const headers = new Headers(init?.headers)
    if (!headers.has("content-type")) headers.set("content-type", "text/event-stream")
    if (!headers.has("cache-control")) headers.set("cache-control", "no-cache, no-transform")
    if (!headers.has("x-accel-buffering")) headers.set("x-accel-buffering", "no")

    return new Response(readable, { ...init, status: init?.status ?? 200, headers })
  })
}
