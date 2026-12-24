/**
 * Controllable cron job execution, overlap protection, draining, and isolated job registries.
 */

import { type CronSchedule, parseCron, validateTimezone } from "./schedule.ts"

const MAX_TIMEOUT_MS = 2_147_483_647 // 32-bit signed int timer clamp

export interface CronJobConfig {
  /** Unique job identifier. */
  readonly name: string
  /** 5/6-field cron expression or alias (`@daily`, `@hourly`, `@every 30s`). */
  readonly schedule: string
  /** Job handler executed on each scheduled tick. */
  readonly run: () => void | Promise<void>
  /** IANA timezone (e.g. `"America/New_York"`, `"UTC"`). Default: local system timezone. */
  readonly timezone?: string
  /** Skip tick if the previous execution is still running. Default: true. */
  readonly preventOverlap?: boolean
  /** Execute once immediately when started. Default: false. */
  readonly runOnInit?: boolean
  /** Maximum executions before auto-stopping. Default: unlimited. */
  readonly maxRuns?: number
  /** Call `.unref()` on internal timer so it does not keep the event loop alive. Default: true. */
  readonly unref?: boolean
  /** Start automatically when mounted via `cron`. Default: true. */
  readonly autoStart?: boolean
  /** Called when `run` throws or rejects. Without it, the error is printed. */
  readonly onError?: (error: unknown, name: string) => void | Promise<void>
}

export interface CronJobStats {
  readonly name: string
  readonly schedule: string
  readonly running: boolean
  readonly active: boolean
  readonly runs: number
  readonly errors: number
  readonly skipped: number
  readonly lastRunAt: string | null
  readonly nextRunAt: string | null
}

export interface CronJob {
  readonly name: string
  readonly schedule: CronSchedule
  readonly isActive: boolean
  readonly isRunning: boolean
  start(): void
  stop(): void
  trigger(): Promise<void>
  drain(): Promise<void>
  stats(): CronJobStats
  [Symbol.asyncDispose](): Promise<void>
}

export interface CronRegistry {
  get(name: string): CronJob | undefined
  list(): readonly CronJob[]
  trigger(name: string): Promise<void>
  stopAll(): void
  drain(): Promise<void>
  status(): readonly CronJobStats[]
  [Symbol.asyncDispose](): Promise<void>
}

export function validateJobConfig(config: CronJobConfig): CronSchedule {
  if (config.maxRuns !== undefined && (!Number.isInteger(config.maxRuns) || config.maxRuns < 0)) {
    throw new Error(
      `@hyper/cron: maxRuns must be a non-negative integer, got ${String(config.maxRuns)}.`,
    )
  }
  if (config.timezone !== undefined) {
    validateTimezone(config.timezone)
  }
  return parseCron(config.schedule)
}

/** Create a standalone controllable cron job. */
export function createCron(config: CronJobConfig): CronJob {
  const schedule = validateJobConfig(config)
  const preventOverlap = config.preventOverlap ?? true
  const unref = config.unref ?? true
  const maxRuns = config.maxRuns

  let timer: ReturnType<typeof setTimeout> | null = null
  let active = false
  let inFlight = 0
  let runs = 0
  let errors = 0
  let skipped = 0
  let lastRunAt: string | null = null
  let nextRunAt: Date | null = null
  const inFlightPromises = new Set<Promise<void>>()

  const clearTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const reachedMax = (): boolean => maxRuns !== undefined && runs >= maxRuns

  /** Never throws: a broken error reporter mustn't stop the job. */
  const report = async (error: unknown): Promise<void> => {
    if (config.onError === undefined) {
      console.error(`@hyper/cron: job "${config.name}" failed:`, error)
      return
    }
    try {
      await config.onError(error, config.name)
    } catch (reportError) {
      console.error(`@hyper/cron: onError of job "${config.name}" failed:`, reportError)
      console.error(`@hyper/cron: job "${config.name}" failed:`, error)
    }
  }

  const stop = (): void => {
    active = false
    nextRunAt = null
    clearTimer()
  }

  const execute = async (): Promise<void> => {
    if (reachedMax()) {
      stop()
      return
    }
    if (preventOverlap && inFlight > 0) {
      skipped += 1
      return
    }
    inFlight += 1
    runs += 1
    lastRunAt = new Date().toISOString()
    if (reachedMax()) {
      clearTimer()
      nextRunAt = null
    }
    const runPromise: Promise<void> = (async () => {
      try {
        await config.run()
      } catch (err) {
        errors += 1
        await report(err)
      } finally {
        inFlight -= 1
        if (reachedMax()) stop()
      }
    })()
    inFlightPromises.add(runPromise)
    try {
      await runPromise
    } finally {
      inFlightPromises.delete(runPromise)
    }
  }

  const scheduleNext = (after = new Date()): void => {
    if (!active || reachedMax()) return
    clearTimer()
    const target = schedule.nextRun(after, config.timezone)
    wait(target)
  }

  const wait = (target: Date): void => {
    nextRunAt = target
    const delay = Math.max(1, target.getTime() - Date.now())
    const waitMs = Math.min(delay, MAX_TIMEOUT_MS)

    timer = setTimeout(() => {
      timer = null
      if (!active) return
      if (Date.now() + 5 < target.getTime()) {
        // Long-horizon timer clamped at MAX_TIMEOUT_MS; keep waiting.
        wait(target)
        return
      }
      if (reachedMax()) {
        stop()
        return
      }
      void execute()
      // Timers can fire a little early, which must not schedule the same tick again.
      if (active && !reachedMax()) {
        scheduleNext(new Date(Math.max(Date.now(), target.getTime())))
      }
    }, waitMs)

    if (unref && typeof timer.unref === "function") {
      timer.unref()
    }
  }

  const start = (): void => {
    if (active || reachedMax()) return
    active = true
    if (config.runOnInit) {
      void execute()
    }
    if (active && !reachedMax()) {
      scheduleNext()
    }
  }

  const drain = async (): Promise<void> => {
    while (inFlightPromises.size > 0) {
      await Promise.all(inFlightPromises)
    }
  }

  return {
    name: config.name,
    schedule,
    get isActive(): boolean {
      return active
    },
    get isRunning(): boolean {
      return inFlight > 0
    },
    start,
    stop,
    trigger: execute,
    drain,
    stats(): CronJobStats {
      return {
        name: config.name,
        schedule: config.schedule,
        running: inFlight > 0,
        active,
        runs,
        errors,
        skipped,
        lastRunAt,
        nextRunAt: nextRunAt ? nextRunAt.toISOString() : null,
      }
    },
    async [Symbol.asyncDispose](): Promise<void> {
      stop()
      await drain()
    },
  }
}

export function createCronRegistry(configs: readonly CronJobConfig[]): CronRegistry {
  const jobMap = new Map<string, CronJob>()
  const jobList: CronJob[] = []

  for (let i = 0; i < configs.length; i++) {
    const cfg = configs[i]!
    const job = createCron(cfg)
    jobMap.set(cfg.name, job)
    jobList.push(job)
  }

  const stopAll = (): void => {
    for (let i = 0; i < jobList.length; i++) {
      jobList[i]!.stop()
    }
  }

  const drain = async (): Promise<void> => {
    await Promise.all(jobList.map((j) => j.drain()))
  }

  return {
    get(name: string): CronJob | undefined {
      return jobMap.get(name)
    },
    list(): readonly CronJob[] {
      return jobList
    },
    async trigger(name: string): Promise<void> {
      const job = jobMap.get(name)
      if (!job) throw new Error(`@hyper/cron: unknown job "${name}".`)
      await job.trigger()
    },
    stopAll,
    drain,
    status(): readonly CronJobStats[] {
      return jobList.map((j) => j.stats())
    },
    async [Symbol.asyncDispose](): Promise<void> {
      stopAll()
      await drain()
    },
  }
}
