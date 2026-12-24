/** Effect `Stream` → HTTP streaming and Server-Sent Events with pull backpressure & disconnect interruption. */

import { Cause, Context, Effect, Exit, Fiber, Latch, Option, Pull, Stream } from "effect"
import { HyperRequest } from "./services.ts"

let utf8Encoder: TextEncoder | undefined

function encodeUtf8(value: string): Uint8Array {
  return (utf8Encoder ??= new TextEncoder()).encode(value)
}

/** One Server-Sent Event payload emitted by `effectSse()`. */
export interface EffectSseEvent<T = unknown> {
  readonly data: T
  readonly event?: string | undefined
  readonly id?: string | undefined
  readonly retry?: number | undefined
}

function sanitizeSseField(value: string): string {
  return value.replace(/[\r\n\0]/g, "")
}

function safeClose(controller: ReadableStreamDefaultController<Uint8Array>): void {
  try {
    controller.close()
  } catch {
    // Stream already closed or cancelled by consumer.
  }
}

function safeError(controller: ReadableStreamDefaultController<Uint8Array>, err: unknown): void {
  try {
    controller.error(err)
  } catch {
    // Stream already closed or cancelled by consumer.
  }
}

function runStreamToReadable<A, E, R>(
  source: Stream.Stream<A, E, R>,
  ctx: Context.Context<R>,
  encode: (value: A) => Uint8Array,
): ReadableStream<Uint8Array> {
  const latch = Latch.makeUnsafe(false)
  let closed = false
  let pendingResolve: (() => void) | undefined
  let cancelStream: (() => Promise<void> | void) | undefined

  const settlePull = (): void => {
    const resolve = pendingResolve
    pendingResolve = undefined
    resolve?.()
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      const reqOpt = Context.getOption(ctx as Context.Context<never>, HyperRequest)
      const signal = Option.isSome(reqOpt) ? reqOpt.value.signal : undefined
      if (signal?.aborted) {
        closed = true
        safeClose(controller)
        return
      }

      const program = Effect.scoped(
        Effect.gen(function* () {
          const pull = yield* Stream.toPull(source)
          while (!closed) {
            yield* latch.await
            latch.closeUnsafe()
            if (closed) return
            const chunk = yield* pull
            if (closed) return
            let enqueueFailed = false
            for (let i = 0; i < chunk.length; i++) {
              if (closed) return
              const bytes = encode(chunk[i]!)
              try {
                controller.enqueue(bytes)
              } catch {
                enqueueFailed = true
                break
              }
            }
            settlePull()
            if (enqueueFailed) {
              closed = true
              return
            }
          }
        }).pipe(Pull.catchDone(() => Effect.void)),
      )

      const fiber = Effect.runForkWith(ctx)(program)

      const onAbort = (): void => {
        closed = true
        settlePull()
        fiber.interruptUnsafe()
        safeClose(controller)
      }
      signal?.addEventListener("abort", onAbort, { once: true })

      cancelStream = () => {
        closed = true
        signal?.removeEventListener("abort", onAbort)
        settlePull()
        return Effect.runPromise(Effect.asVoid(Fiber.interrupt(fiber)))
      }

      fiber.addObserver((exit) => {
        signal?.removeEventListener("abort", onAbort)
        cancelStream = undefined
        settlePull()
        if (closed || Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) {
          closed = true
          safeClose(controller)
        } else {
          closed = true
          safeError(controller, Cause.squash(exit.cause))
        }
      })
    },
    pull() {
      if (closed) return Promise.resolve()
      return new Promise<void>((resolve) => {
        pendingResolve = resolve
        latch.openUnsafe()
      })
    },
    cancel() {
      const stop = cancelStream
      cancelStream = undefined
      return stop?.()
    },
  })
}

/** Convert an Effect `Stream<string | Uint8Array, E, R>` into a streaming HTTP `Response`. */
export function effectStream<E, R>(
  source: Stream.Stream<string | Uint8Array, E, R>,
  init?: ResponseInit,
): Effect.Effect<Response, never, R> {
  return Effect.map(Effect.context<R>(), (ctx: Context.Context<R>) => {
    const readable = runStreamToReadable(source, ctx, (chunk) =>
      typeof chunk === "string" ? encodeUtf8(chunk) : chunk,
    )
    return new Response(readable, { ...init, status: init?.status ?? 200 })
  })
}

/** Convert an Effect `Stream<EffectSseEvent, E, R>` into a Server-Sent Events `Response`. */
export function effectSse<E, R>(
  source: Stream.Stream<EffectSseEvent<unknown>, E, R>,
  init?: ResponseInit,
): Effect.Effect<Response, never, R> {
  return Effect.map(Effect.context<R>(), (ctx: Context.Context<R>) => {
    const readable = runStreamToReadable(source, ctx, (ev) => {
      let chunk = ""
      if (ev.id !== undefined) chunk += `id: ${sanitizeSseField(ev.id)}\n`
      if (ev.event !== undefined) chunk += `event: ${sanitizeSseField(ev.event)}\n`
      if (ev.retry !== undefined && Number.isFinite(ev.retry)) {
        chunk += `retry: ${Math.max(0, Math.trunc(ev.retry))}\n`
      }
      const raw = typeof ev.data === "string" ? ev.data : (JSON.stringify(ev.data) ?? "")
      const lines = raw.split(/\r\n|\r|\n/)
      for (let i = 0; i < lines.length; i++) {
        chunk += `data: ${lines[i]!}\n`
      }
      chunk += "\n"
      return encodeUtf8(chunk)
    })

    const headers = new Headers(init?.headers)
    if (!headers.has("content-type")) headers.set("content-type", "text/event-stream")
    if (!headers.has("cache-control")) headers.set("cache-control", "no-cache, no-transform")
    if (!headers.has("x-accel-buffering")) headers.set("x-accel-buffering", "no")

    return new Response(readable, { ...init, status: init?.status ?? 200, headers })
  })
}
