/**
 * Effect `Stream` → HTTP streaming & Server-Sent Events responses.
 *
 * Both helpers return an `Effect.Effect<Response, never, R>` that captures
 * the active Effect `Context<R>` (so the stream can use services from your
 * Layers!) and automatically interrupts the underlying Effect fiber when
 * the HTTP client disconnects or cancels the stream.
 */

import { Context, Effect, Exit, Stream } from "effect"

const UTF8_ENCODER = new TextEncoder()

/** One Server-Sent Event payload emitted by `effectSse()`. */
export interface EffectSseEvent<T = unknown> {
  readonly data: T
  readonly event?: string | undefined
  readonly id?: string | undefined
  readonly retry?: number | undefined
}

/**
 * Convert an Effect `Stream<string | Uint8Array, E, R>` into a streaming HTTP
 * `Response`. Automatically interrupts the stream fiber if the client cancels.
 */
export function effectStream<E, R>(
  source: Stream.Stream<string | Uint8Array, E, R>,
  init?: ResponseInit,
): Effect.Effect<Response, never, R> {
  return Effect.map(Effect.context<R>(), (ctx: Context.Context<R>) => {
    let cancelFiber: (() => void) | undefined

    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        const program = Stream.runForEach(source, (chunk) =>
          Effect.sync(() => {
            controller.enqueue(typeof chunk === "string" ? UTF8_ENCODER.encode(chunk) : chunk)
          }),
        )
        const fiber = Effect.runForkWith(ctx)(program)
        cancelFiber = () => {
          fiber.interruptUnsafe()
        }
        fiber.addObserver((exit) => {
          cancelFiber = undefined
          if (Exit.isSuccess(exit)) {
            try {
              controller.close()
            } catch {
              // Stream already closed/cancelled by consumer.
            }
          } else {
            try {
              controller.error(exit.cause)
            } catch {
              // Stream already closed/cancelled by consumer.
            }
          }
        })
      },
      cancel() {
        cancelFiber?.()
        cancelFiber = undefined
      },
    })

    return new Response(readable, { ...init, status: init?.status ?? 200 })
  })
}

/**
 * Convert an Effect `Stream<EffectSseEvent, E, R>` into a Server-Sent Events
 * (`text/event-stream`) HTTP `Response`. Automatically interrupts the stream
 * fiber on client disconnect.
 */
export function effectSse<E, R>(
  source: Stream.Stream<EffectSseEvent<unknown>, E, R>,
  init?: ResponseInit,
): Effect.Effect<Response, never, R> {
  return Effect.map(Effect.context<R>(), (ctx: Context.Context<R>) => {
    let cancelFiber: (() => void) | undefined

    const readable = new ReadableStream<Uint8Array>({
      start(controller) {
        const program = Stream.runForEach(source, (ev) =>
          Effect.sync(() => {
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
            controller.enqueue(UTF8_ENCODER.encode(chunk))
          }),
        )
        const fiber = Effect.runForkWith(ctx)(program)
        cancelFiber = () => {
          fiber.interruptUnsafe()
        }
        fiber.addObserver((exit) => {
          cancelFiber = undefined
          if (Exit.isSuccess(exit)) {
            try {
              controller.close()
            } catch {
              // Stream already closed/cancelled by consumer.
            }
          } else {
            try {
              controller.error(exit.cause)
            } catch {
              // Stream already closed/cancelled by consumer.
            }
          }
        })
      },
      cancel() {
        cancelFiber?.()
        cancelFiber = undefined
      },
    })

    const headers = new Headers(init?.headers)
    if (!headers.has("content-type")) headers.set("content-type", "text/event-stream")
    if (!headers.has("cache-control")) headers.set("cache-control", "no-cache, no-transform")
    if (!headers.has("x-accel-buffering")) headers.set("x-accel-buffering", "no")

    return new Response(readable, { ...init, status: init?.status ?? 200, headers })
  })
}
