/**
 * @hyper/health — Kubernetes & load-balancer health probe plugin for Hyper.
 *
 * Mounts `/livez`, `/readyz`, and `/healthz` in `preRoute`:
 *   - `/livez`   — zero-alloc fast liveness check (200 while event loop is alive)
 *   - `/readyz`  — runs dependency checks in parallel; returns 503 if failing or draining
 *   - `/healthz` — full status report with per-check latencies, uptime, and drain state
 *
 * Features per-check timeouts, optional result caching (`cacheMs`) to shield
 * databases from probe storms, and `ctx.health.setDraining(true)` for graceful
 * rolling deploys.
 */

import { type HyperPlugin, requestPathname } from "@hyper/core"

export type HealthCheckFn = () =>
  | void
  | boolean
  | { readonly ok: boolean; readonly message?: string; readonly details?: unknown }
  | Promise<
      | void
      | boolean
      | { readonly ok: boolean; readonly message?: string; readonly details?: unknown }
    >

/** A check, or one whose failure is reported without failing the probe. */
export type HealthCheck =
  HealthCheckFn | { readonly check: HealthCheckFn; readonly required?: boolean }

export interface HealthCheckResult {
  readonly status: "pass" | "fail"
  /** `false` when the app stays ready without it. */
  readonly required?: false
  readonly durationMs: number
  readonly message?: string
  readonly details?: unknown
}

export interface HealthReport {
  readonly status: "ok" | "degraded" | "draining"
  readonly uptimeMs: number
  readonly timestamp: string
  readonly checks: Readonly<Record<string, HealthCheckResult>>
}

export interface HealthConfig {
  /** Combined health endpoint path. Set `false` to disable. Default: `"/healthz"`. */
  readonly path?: string | false
  /** Liveness probe path. Set `false` to disable. Default: `"/livez"`. */
  readonly livenessPath?: string | false
  /** Readiness probe path. Set `false` to disable. Default: `"/readyz"`. */
  readonly readinessPath?: string | false
  /**
   * Named dependency checks executed in parallel for readiness & health. For a dependency
   * the app can run without, pass `{ check, required: false }`.
   */
  readonly checks?: Readonly<Record<string, HealthCheck>>
  /** Timeout per check in milliseconds. Default: `3000`. */
  readonly timeoutMs?: number
  /** Cache check results for N ms to prevent probe storms. Default: `0` (no cache). */
  readonly cacheMs?: number
  /**
   * Include error messages in the response. Default: `false`, because probes are usually
   * public and messages can name internal hosts. Failures are logged either way.
   */
  readonly exposeErrors?: boolean
}

export interface HealthController {
  readonly draining: boolean
  setDraining(draining: boolean): void
  registerCheck(name: string, check: HealthCheck): void
  removeCheck(name: string): void
  runChecks(): Promise<HealthReport>
}

declare module "@hyper/core" {
  interface AppContext {
    readonly health?: HealthController
  }
}

const JSON_HEADERS_OK: ResponseInit = {
  status: 200,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  },
}

const JSON_HEADERS_FAIL: ResponseInit = {
  status: 503,
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  },
}

const nowNs: () => number =
  typeof Bun !== "undefined" ? Bun.nanoseconds : () => performance.now() * 1_000_000

async function runSingleCheck(fn: HealthCheckFn, timeoutMs: number): Promise<HealthCheckResult> {
  const startNs = nowNs()
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    const work = Promise.resolve().then(() => fn())
    if (timeoutMs > 0) work.catch(() => {})
    const outcome =
      timeoutMs > 0
        ? await Promise.race([
            work,
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () => reject(new Error(`Timed out after ${timeoutMs}ms`)),
                timeoutMs,
              )
              if (typeof timer.unref === "function") timer.unref()
            }),
          ])
        : await work

    const durationMs = Number(((nowNs() - startNs) / 1_000_000).toFixed(2))
    if (outcome === false) {
      return { status: "fail", durationMs }
    }
    if (outcome && typeof outcome === "object" && "ok" in outcome) {
      return {
        status: outcome.ok ? "pass" : "fail",
        durationMs,
        ...(outcome.message !== undefined && { message: outcome.message }),
        ...(outcome.details !== undefined && { details: outcome.details }),
      }
    }
    return { status: "pass", durationMs }
  } catch (err) {
    const durationMs = Number(((nowNs() - startNs) / 1_000_000).toFixed(2))
    const message = err instanceof Error ? err.message : String(err)
    return {
      status: "fail",
      durationMs,
      message,
    }
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

export function createHealthController(config: HealthConfig = {}): HealthController {
  const startedAt = Date.now()
  const timeoutMs = config.timeoutMs ?? 3_000
  const cacheMs = config.cacheMs ?? 0
  const exposeErrors = config.exposeErrors ?? false
  const checkMap = new Map<string, HealthCheck>(Object.entries(config.checks ?? {}))

  const failing = new Set<string>()
  let draining = false
  let cachedReport: HealthReport | null = null
  let cachedAt = 0
  let inFlight: Promise<HealthReport> | null = null
  let generation = 0

  const executeChecks = async (gen: number): Promise<HealthReport> => {
    const now = Date.now()
    const entries = [...checkMap.entries()]
    const results = await Promise.all(
      entries.map(async ([name, entry]) => {
        const check = typeof entry === "function" ? entry : entry.check
        const res = await runSingleCheck(check, timeoutMs)
        const optional = typeof entry !== "function" && entry.required === false
        return [name, optional ? { ...res, required: false as const } : res] as const
      }),
    )

    const checks: Record<string, HealthCheckResult> = {}
    let allOk = true
    for (let i = 0; i < results.length; i++) {
      const [name, res]: readonly [string, HealthCheckResult] = results[i]!
      if (res.status === "pass") {
        failing.delete(name)
        checks[name] = res
        continue
      }
      if (res.required !== false) allOk = false
      // Log once per outage: probes run every few seconds.
      if (!failing.has(name)) console.error(`hyper: health check "${name}" failed:`, res.message)
      failing.add(name)
      const { message: _hiddenMessage, details: _hiddenDetails, ...safe } = res
      checks[name] = exposeErrors ? res : safe
    }

    const status: HealthReport["status"] = draining ? "draining" : allOk ? "ok" : "degraded"
    const report: HealthReport = {
      status,
      uptimeMs: now - startedAt,
      timestamp: new Date(now).toISOString(),
      checks,
    }

    if (!draining && cacheMs > 0 && gen === generation) {
      cachedReport = report
      cachedAt = Date.now()
    }
    return report
  }

  const runChecks = (): Promise<HealthReport> => {
    const now = Date.now()
    if (!draining && cacheMs > 0 && cachedReport !== null && now - cachedAt < cacheMs) {
      return Promise.resolve(cachedReport)
    }
    if (!draining && cacheMs > 0 && inFlight !== null) {
      return inFlight
    }

    const gen = generation
    const pending = executeChecks(gen)
    if (!draining && cacheMs > 0) {
      inFlight = pending
      pending.finally(() => {
        if (inFlight === pending) inFlight = null
      })
    }
    return pending
  }

  const invalidate = (): void => {
    generation++
    cachedReport = null
    inFlight = null
  }

  return {
    get draining(): boolean {
      return draining
    },
    setDraining(val: boolean): void {
      draining = val
      invalidate()
    },
    registerCheck(name: string, check: HealthCheck): void {
      checkMap.set(name, check)
      invalidate()
    },
    removeCheck(name: string): void {
      checkMap.delete(name)
      invalidate()
    },
    runChecks,
  }
}

/**
 * Hyper plugin serving `/livez`, `/readyz`, and `/healthz` probes via `preRoute`
 * and exposing `ctx.health` for graceful draining.
 */
export function health(config: HealthConfig = {}): HyperPlugin {
  const healthPath = config.path === undefined ? "/healthz" : config.path
  const livenessPath = config.livenessPath === undefined ? "/livez" : config.livenessPath
  const readinessPath = config.readinessPath === undefined ? "/readyz" : config.readinessPath
  const controller = createHealthController(config)
  const startedAt = Date.now()

  return {
    name: "@hyper/health",
    context() {
      return { health: controller }
    },
    request: {
      preRoute({ req }) {
        if (req.method !== "GET" && req.method !== "HEAD") return undefined
        const pathname = requestPathname(req)

        if (livenessPath !== false && pathname === livenessPath) {
          const body =
            req.method === "HEAD"
              ? null
              : JSON.stringify({ status: "ok", uptimeMs: Date.now() - startedAt })
          return new Response(body, JSON_HEADERS_OK)
        }

        if (
          (readinessPath !== false && pathname === readinessPath) ||
          (healthPath !== false && pathname === healthPath)
        ) {
          return controller.runChecks().then((report) => {
            const ok = report.status === "ok"
            const body = req.method === "HEAD" ? null : JSON.stringify(report)
            return new Response(body, ok ? JSON_HEADERS_OK : JSON_HEADERS_FAIL)
          })
        }

        return undefined
      },
    },
  }
}
