/**
 * Shared coarse timeout wheel (avoids per-request `setTimeout` syscalls for >= 1000ms).
 */

import { HyperError } from "./error.ts"

class TimeoutEntry {
  readonly deadline: number
  readonly ms: number
  readonly reject: (err: HyperError) => void
  constructor(deadline: number, ms: number, reject: (err: HyperError) => void) {
    this.deadline = deadline
    this.ms = ms
    this.reject = reject
  }
}

const coarseTimeouts = new Set<TimeoutEntry>()
let coarseTimer: ReturnType<typeof setInterval> | null = null

function startCoarseWheel(): void {
  if (coarseTimer !== null) return
  coarseTimer = setInterval(() => {
    const now = Date.now()
    for (const entry of coarseTimeouts) {
      if (now >= entry.deadline) {
        coarseTimeouts.delete(entry)
        entry.reject(timeoutError(entry.ms))
      }
    }
    if (coarseTimeouts.size === 0 && coarseTimer !== null) {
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

export function withTimeout<T>(promise: PromiseLike<T>, ms: number): Promise<T> {
  if (ms >= 1000) {
    return new Promise<T>((resolve, reject) => {
      const entry = new TimeoutEntry(Date.now() + ms, ms, reject)
      coarseTimeouts.add(entry)
      startCoarseWheel()
      Promise.resolve(promise).then(
        (v) => {
          coarseTimeouts.delete(entry)
          resolve(v)
        },
        (err) => {
          coarseTimeouts.delete(entry)
          reject(err)
        },
      )
    })
  }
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
