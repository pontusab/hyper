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

function settleEntry(entry: TimeoutEntry): boolean {
  if (entry.done) return false
  entry.done = true
  unlink(entry)
  return true
}

function runWithDeadline<T>(
  promise: PromiseLike<T>,
  ms: number,
  onValue: (value: T) => void,
  onError: (err: unknown) => void,
): void {
  if (ms < 1000) {
    let done = false
    const t = setTimeout(() => {
      if (done) return
      done = true
      onError(timeoutError(ms))
    }, ms)
    unref(t)
    const finish = (): boolean => {
      if (done) return false
      done = true
      clearTimeout(t)
      return true
    }
    const p = promise instanceof Promise ? promise : Promise.resolve(promise)
    p.then(
      (v) => {
        if (finish()) onValue(v)
      },
      (e) => {
        if (finish()) onError(e)
      },
    )
    return
  }
  const entry: TimeoutEntry = {
    deadline: Date.now() + ms,
    ms,
    expire: onError,
    prev: null,
    next: head,
    done: false,
  }
  if (head) head.prev = entry
  head = entry
  if (wheel === null) startWheel()
  const p = promise instanceof Promise ? promise : Promise.resolve(promise)
  p.then(
    (v) => {
      if (settleEntry(entry)) onValue(v)
    },
    (e) => {
      if (settleEntry(entry)) onError(e)
    },
  )
}

export function withTimeout<T>(promise: PromiseLike<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => runWithDeadline(promise, ms, resolve, reject))
}

function invokeErr<R>(
  err: unknown,
  onErr: (err: unknown) => R | PromiseLike<R>,
  resolve: (value: R | PromiseLike<R>) => void,
  reject: (reason?: unknown) => void,
): void {
  try {
    resolve(onErr(err))
  } catch (e) {
    reject(e)
  }
}

/** Settle a thenable with `onOk`/`onErr` and an optional deadline (`ms <= 0` disables it). */
export function settle<T, R>(
  promise: PromiseLike<T>,
  ms: number,
  onOk: (value: T) => R | PromiseLike<R>,
  onErr: (err: unknown) => R | PromiseLike<R>,
): Promise<R> {
  if (ms <= 0) {
    const p = promise instanceof Promise ? promise : Promise.resolve(promise)
    return p.then((value) => {
      try {
        return onOk(value)
      } catch (e) {
        return onErr(e)
      }
    }, onErr)
  }
  return new Promise<R>((resolve, reject) =>
    runWithDeadline(
      promise,
      ms,
      (value) => {
        try {
          resolve(onOk(value))
        } catch (e) {
          invokeErr(e, onErr, resolve, reject)
        }
      },
      (err) => invokeErr(err, onErr, resolve, reject),
    ),
  )
}
