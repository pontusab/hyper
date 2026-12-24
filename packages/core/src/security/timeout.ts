/**
 * Request deadline enforcement backed by a shared 500ms coarse timer wheel
 * (avoids per-request `setTimeout` allocations for deadlines >= 1000ms).
 */

import { HyperError } from "./error.ts"

interface TimeoutEntry {
  readonly deadline: number
  readonly ms: number
  readonly expire: (err: HyperError) => void
  prev: TimeoutEntry | null
  next: TimeoutEntry | null
  done: boolean
}

let head: TimeoutEntry | null = null
let wheel: ReturnType<typeof setInterval> | null = null

const unref = (t: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void => {
  ;(t as { unref?: () => void }).unref?.()
}

function unlink(e: TimeoutEntry): void {
  if (e.prev) e.prev.next = e.next
  else head = e.next
  if (e.next) e.next.prev = e.prev
  e.prev = e.next = null
}

function startWheel(): void {
  if (wheel !== null) return
  wheel = setInterval(() => {
    const now = Date.now()
    for (let e = head; e !== null;) {
      const next = e.next
      if (now >= e.deadline) {
        e.done = true
        unlink(e)
        e.expire(timeoutError(e.ms))
      }
      e = next
    }
    if (head === null && wheel !== null) {
      clearInterval(wheel)
      wheel = null
    }
  }, 500)
  unref(wheel)
}

export function timeoutError(ms: number): HyperError {
  return new HyperError({
    status: 504,
    code: "request_timeout",
    message: `Handler exceeded ${ms}ms timeout.`,
  })
}

export function withTimeout<T>(promise: PromiseLike<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (ms < 1000) {
      const t = setTimeout(() => reject(timeoutError(ms)), ms)
      unref(t)
      Promise.resolve(promise).then(
        (v) => (clearTimeout(t), resolve(v)),
        (e) => (clearTimeout(t), reject(e)),
      )
      return
    }
    const entry: TimeoutEntry = {
      deadline: Date.now() + ms,
      ms,
      expire: reject,
      prev: null,
      next: head,
      done: false,
    }
    if (head) head.prev = entry
    head = entry
    startWheel()
    const finish = (cb: () => void): void => {
      if (entry.done) return
      entry.done = true
      unlink(entry)
      cb()
    }
    Promise.resolve(promise).then(
      (v) => finish(() => resolve(v)),
      (e) => finish(() => reject(e)),
    )
  })
}

/** Settle a thenable with `onOk`/`onErr` and an optional deadline (`ms <= 0` disables it). */
export function settle<T, R>(
  promise: PromiseLike<T>,
  ms: number,
  onOk: (value: T) => R | PromiseLike<R>,
  onErr: (err: unknown) => R | PromiseLike<R>,
): Promise<R> {
  return (ms > 0 ? withTimeout(promise, ms) : Promise.resolve(promise)).then((value) => {
    try {
      return onOk(value)
    } catch (e) {
      return onErr(e)
    }
  }, onErr)
}
