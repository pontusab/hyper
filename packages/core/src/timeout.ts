/**
 * Shared coarse timeout wheel (avoids per-request `setTimeout` syscalls for >= 1000ms).
 */

import { HyperError } from "./error.ts"

/** Intrusive doubly linked list node: O(1) link/unlink with no `Set` hashing per request. */
class TimeoutEntry {
  readonly deadline: number
  readonly ms: number
  readonly expire: (err: HyperError) => void
  prev: TimeoutEntry | null = null
  next: TimeoutEntry | null = null
  settled = false
  constructor(deadline: number, ms: number, expire: (err: HyperError) => void) {
    this.deadline = deadline
    this.ms = ms
    this.expire = expire
  }
}

let head: TimeoutEntry | null = null
let coarseTimer: ReturnType<typeof setInterval> | null = null

function link(entry: TimeoutEntry): void {
  entry.next = head
  if (head !== null) head.prev = entry
  head = entry
}

function unlink(entry: TimeoutEntry): void {
  if (entry.prev !== null) entry.prev.next = entry.next
  else head = entry.next
  if (entry.next !== null) entry.next.prev = entry.prev
  entry.prev = null
  entry.next = null
}

function startCoarseWheel(): void {
  if (coarseTimer !== null) return
  coarseTimer = setInterval(() => {
    const now = Date.now()
    let entry = head
    while (entry !== null) {
      const next: TimeoutEntry | null = entry.next
      if (now >= entry.deadline) {
        entry.settled = true
        unlink(entry)
        entry.expire(timeoutError(entry.ms))
      }
      entry = next
    }
    if (head === null && coarseTimer !== null) {
      clearInterval(coarseTimer)
      coarseTimer = null
    }
  }, 500)
  if (typeof (coarseTimer as { unref?: () => void }).unref === "function") {
    ;(coarseTimer as { unref: () => void }).unref()
  }
}

export function timeoutError(ms: number): HyperError {
  return new HyperError({
    status: 504,
    code: "request_timeout",
    message: `Handler exceeded ${ms}ms timeout.`,
    why: "The handler did not produce a response in time.",
    fix: "Make the handler faster, raise `security.requestTimeoutMs`, or set `.meta({ timeoutMs })` per-route.",
  })
}

/**
 * `promise.then(onOk, onErr)` with an optional deadline (`ms <= 0` disables it).
 *
 * Runs the continuation inside the race instead of chaining `.then()` onto it,
 * which saves a Promise, two closures, and a microtask hop per async request.
 * On timeout `onErr` receives the 504 error and the late result is dropped.
 * It also receives what `onOk` throws, such as a value JSON can't hold.
 */
export function settle<T, R>(
  promise: PromiseLike<T>,
  ms: number,
  onOk: (value: T) => R | PromiseLike<R>,
  onErr: (err: unknown) => R | PromiseLike<R>,
): Promise<R> {
  if (!(ms > 0) || ms < 1000) {
    return (ms > 0 ? withTimer(promise, ms) : Promise.resolve(promise)).then((value) => {
      try {
        return onOk(value)
      } catch (e) {
        return onErr(e)
      }
    }, onErr)
  }
  return new Promise<R>((resolve, reject) => {
    const fail = (err: unknown): void => {
      try {
        resolve(onErr(err))
      } catch (e) {
        reject(e)
      }
    }
    const entry = new TimeoutEntry(Date.now() + ms, ms, fail)
    link(entry)
    startCoarseWheel()
    Promise.resolve(promise).then(
      (value) => {
        if (entry.settled) return
        entry.settled = true
        unlink(entry)
        try {
          resolve(onOk(value))
        } catch (e) {
          fail(e)
        }
      },
      (err) => {
        if (entry.settled) return
        entry.settled = true
        unlink(entry)
        fail(err)
      },
    )
  })
}

export function withTimeout<T>(promise: PromiseLike<T>, ms: number): Promise<T> {
  return ms < 1000 ? withTimer(promise, ms) : settle<T, T>(promise, ms, identity, rethrow)
}

function identity<T>(value: T): T {
  return value
}

function rethrow(err: unknown): never {
  throw err
}

/** Precise per-call timer for sub-second deadlines the coarse wheel can't honor. */
function withTimer<T>(promise: PromiseLike<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(timeoutError(ms))
    }, ms)
    if (typeof (timer as { unref?: () => void }).unref === "function") {
      ;(timer as { unref: () => void }).unref()
    }
    Promise.resolve(promise).then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}
