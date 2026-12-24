/**
 * @hyper/circuit-breaker — low-overhead 3-state circuit breaker for Hyper.
 *
 * Prevents cascading failures by short-circuiting requests when an upstream
 * dependency or route repeatedly fails:
 *
 *   closed    — normal operation; counts failures within `windowMs`
 *   open      — immediately fails fast with 503 + `Retry-After` (or custom fallback)
 *   half-open — allows `halfOpenMaxProbes` trial requests; closes after
 *               `successThreshold` consecutive successes or re-opens on failure
 *
 * Zero background timers; preserves Hyper's sync fast path on healthy routes.
 */

import {
  type HandlerReturn,
  HyperError,
  type Middleware,
  isThenable,
  tagMiddleware,
} from "@hyper/core"

export type CircuitState = "closed" | "open" | "half-open"

export interface CircuitStats {
  readonly state: CircuitState
  readonly failures: number
  readonly successes: number
  readonly totalRequests: number
  readonly totalFailures: number
  readonly totalRejected: number
  readonly openedAt: number | null
  readonly nextAttemptAt: number | null
}

export interface CircuitBreakerConfig {
  /** Number of failures within `windowMs` that trips the breaker open. Default: 5. */
  readonly failureThreshold?: number
  /** Rolling failure window in milliseconds. Default: 60_000. */
  readonly windowMs?: number
  /** Cooldown in milliseconds before transitioning `open` → `half-open`. Default: 30_000. */
  readonly resetTimeoutMs?: number
  /** Concurrent probe requests permitted while `half-open`. Default: 1. */
  readonly halfOpenMaxProbes?: number
  /** Consecutive successful probes required to close from `half-open`. Default: 1. */
  readonly successThreshold?: number
  /**
   * Which responses count as failures, both from routes and from `execute(() => fetch(...))`.
   * Default: `res.status >= 500`.
   */
  readonly isFailure?: (res: Response) => boolean
  /** Custom fallback when the circuit is open. Default: `503 Service Unavailable` JSON. */
  readonly fallback?: (req: Request, stats: CircuitStats) => HandlerReturn | Promise<HandlerReturn>
  /** Lifecycle callback invoked on every state transition. */
  readonly onStateChange?: (from: CircuitState, to: CircuitState, stats: CircuitStats) => void
  /** Injectable clock for deterministic testing. Default: `Date.now`. */
  readonly now?: () => number
}

export interface CircuitBreaker {
  readonly state: CircuitState
  stats(): CircuitStats
  reset(): void
  trip(): void
  /** Execute an arbitrary async or sync operation guarded by this breaker. */
  execute<T>(fn: () => T | Promise<T>): T | Promise<T>
  /** Return a Hyper route middleware backed by this breaker instance. */
  middleware(): Middleware
}

function defaultIsFailure(res: Response): boolean {
  return res.status >= 500
}

function defaultFallback(stats: CircuitStats, nowMs: number): Response {
  const retrySec =
    stats.nextAttemptAt !== null ? Math.max(1, Math.ceil((stats.nextAttemptAt - nowMs) / 1000)) : 1
  return new Response(
    JSON.stringify({
      error: "circuit_open",
      message: "Service temporarily unavailable",
      retryAfter: retrySec,
    }),
    {
      status: 503,
      headers: {
        "content-type": "application/json",
        "retry-after": retrySec.toString(),
      },
    },
  )
}

export function createCircuitBreaker(config: CircuitBreakerConfig = {}): CircuitBreaker {
  const failureThreshold = config.failureThreshold ?? 5
  const windowMs = config.windowMs ?? 60_000
  const resetTimeoutMs = config.resetTimeoutMs ?? 30_000
  const halfOpenMaxProbes = config.halfOpenMaxProbes ?? 1
  const successThreshold = config.successThreshold ?? 1
  const isFailure = config.isFailure ?? defaultIsFailure
  const fallback = config.fallback
  const onStateChange = config.onStateChange
  const clock = config.now ?? Date.now

  if (failureThreshold < 1) {
    throw new Error(
      "@hyper/circuit-breaker: `failureThreshold` must be >= 1. " +
        "Fix: pass a positive integer such as `failureThreshold: 5`.",
    )
  }

  let state: CircuitState = "closed"
  let epoch = 0
  let failures = 0
  let windowStart = 0
  let halfOpenSuccesses = 0
  let halfOpenInFlight = 0
  let lastProbeAt = 0
  let totalRequests = 0
  let totalFailures = 0
  let totalRejected = 0
  let openedAt: number | null = null
  let nextAttemptAt: number | null = null

  const snapshot = (): CircuitStats => ({
    state,
    failures,
    successes: halfOpenSuccesses,
    totalRequests,
    totalFailures,
    totalRejected,
    openedAt,
    nextAttemptAt,
  })

  const transition = (to: CircuitState): void => {
    if (state === to) return
    const from = state
    state = to
    epoch += 1
    if (to === "open") {
      const now = clock()
      openedAt = now
      nextAttemptAt = now + resetTimeoutMs
      halfOpenSuccesses = 0
      halfOpenInFlight = 0
    } else if (to === "half-open") {
      halfOpenSuccesses = 0
      halfOpenInFlight = 0
    } else {
      failures = 0
      windowStart = 0
      halfOpenSuccesses = 0
      halfOpenInFlight = 0
      openedAt = null
      nextAttemptAt = null
    }
    onStateChange?.(from, to, snapshot())
  }

  const canAttempt = (): {
    readonly allowed: boolean
    readonly isProbe: boolean
    readonly epoch: number
  } => {
    if (state === "closed") return { allowed: true, isProbe: false, epoch }
    if (state === "open") {
      if (nextAttemptAt !== null && clock() >= nextAttemptAt) {
        transition("half-open")
      } else {
        return { allowed: false, isProbe: false, epoch }
      }
    }
    if (halfOpenInFlight >= halfOpenMaxProbes) {
      // A probe that never settles must not keep the breaker open forever.
      if (clock() - lastProbeAt < resetTimeoutMs) return { allowed: false, isProbe: false, epoch }
      // Advance epoch so the stale timed-out probe cannot corrupt the new probe's state if it later settles.
      epoch += 1
      halfOpenInFlight = 0
      halfOpenSuccesses = 0
    }
    halfOpenInFlight += 1
    lastProbeAt = clock()
    return { allowed: true, isProbe: true, epoch }
  }

  const onSuccess = (isProbe: boolean, attemptEpoch: number): void => {
    if (isProbe) {
      if (attemptEpoch !== epoch || state !== "half-open") return
      halfOpenInFlight = Math.max(0, halfOpenInFlight - 1)
      halfOpenSuccesses += 1
      if (halfOpenSuccesses >= successThreshold) {
        transition("closed")
      }
    }
  }

  const onFailure = (isProbe: boolean, attemptEpoch: number): void => {
    totalFailures += 1
    if (isProbe) {
      if (attemptEpoch !== epoch || state !== "half-open") return
      halfOpenInFlight = Math.max(0, halfOpenInFlight - 1)
      transition("open")
      return
    }
    if (attemptEpoch !== epoch || state !== "closed") return
    const now = clock()
    if (windowStart === 0 || now - windowStart > windowMs) {
      windowStart = now
      failures = 1
    } else {
      failures += 1
    }
    if (failures >= failureThreshold) {
      transition("open")
    }
  }

  /** A 4xx is the caller's mistake; counting it would let bad requests trip the breaker. */
  const onThrown = (error: unknown, isProbe: boolean, attemptEpoch: number): void => {
    if (error instanceof HyperError && error.status < 500) onSuccess(isProbe, attemptEpoch)
    else onFailure(isProbe, attemptEpoch)
  }

  const settle = <T>(out: T, isProbe: boolean, attemptEpoch: number): T => {
    if (out instanceof Response && isFailure(out)) onFailure(isProbe, attemptEpoch)
    else onSuccess(isProbe, attemptEpoch)
    return out
  }

  const execute = <T>(fn: () => T | Promise<T>): T | Promise<T> => {
    totalRequests += 1
    const attempt = canAttempt()
    if (!attempt.allowed) {
      totalRejected += 1
      throw new HyperError({
        status: 503,
        code: "circuit_open",
        message: "Circuit breaker is open",
      })
    }
    try {
      const result = fn()
      if (isThenable<T>(result)) {
        return result.then(
          (val) => settle(val, attempt.isProbe, attempt.epoch),
          (err) => {
            onThrown(err, attempt.isProbe, attempt.epoch)
            throw err
          },
        )
      }
      return settle(result, attempt.isProbe, attempt.epoch)
    } catch (err) {
      onThrown(err, attempt.isProbe, attempt.epoch)
      throw err
    }
  }

  const middleware = (): Middleware => {
    const mw: Middleware = ({ req, next }) => {
      totalRequests += 1
      const attempt = canAttempt()
      if (!attempt.allowed) {
        totalRejected += 1
        return fallback ? fallback(req, snapshot()) : defaultFallback(snapshot(), clock())
      }
      try {
        const out = next()
        if (isThenable<HandlerReturn>(out)) {
          return out.then(
            (v) => settle(v, attempt.isProbe, attempt.epoch),
            (err) => {
              onThrown(err, attempt.isProbe, attempt.epoch)
              throw err
            },
          )
        }
        return settle(out, attempt.isProbe, attempt.epoch)
      } catch (err) {
        onThrown(err, attempt.isProbe, attempt.epoch)
        throw err
      }
    }
    return tagMiddleware(mw, "@hyper/circuit-breaker")
  }

  return {
    get state(): CircuitState {
      return state
    },
    stats: snapshot,
    reset() {
      transition("closed")
    },
    trip() {
      transition("open")
    },
    execute,
    middleware,
  }
}

/** Route/app middleware backed by a dedicated circuit breaker instance. */
export function circuitBreaker(config: CircuitBreakerConfig = {}): Middleware {
  return createCircuitBreaker(config).middleware()
}
