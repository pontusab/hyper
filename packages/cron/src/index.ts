/**
 * @hyper/cron — zero-dependency cron scheduler & Hyper plugin.
 *
 * Supports:
 *   - Standard 5-field (`min hour dom mon dow`) and 6-field (`sec min hour dom mon dow`)
 *     expressions with ranges, steps, lists, and month/weekday names (`MON-FRI`, `JAN`)
 *   - Shorthand aliases: `@yearly`, `@monthly`, `@weekly`, `@daily`, `@hourly`,
 *     and `@every <duration>` (`500ms`, `30s`, `5m`, `1h`)
 *   - Pre-compiled BigInt / 32-bit bitmask tables for microsecond next-run calculation
 *   - Daylight saving: a job at a fixed time inside the skipped hour runs right after it,
 *     and one inside the repeated hour runs once
 *   - Overlap prevention (`preventOverlap: true`), timezone support, manual `.trigger()`,
 *     `unref: true` by default so timers never block graceful process exit
 */

import type { HyperPlugin } from "@hyper/core"

export interface CronSchedule {
  readonly expression: string
  readonly kind: "cron" | "interval"
  readonly intervalMs?: number
  /** Compute the next Date strictly after `from` (default: `new Date()`). */
  nextRun(from?: Date, timezone?: string): Date
}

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
  stats(): CronJobStats
}

export interface CronRegistry {
  get(name: string): CronJob | undefined
  list(): readonly CronJob[]
  trigger(name: string): Promise<void>
  stopAll(): void
  status(): readonly CronJobStats[]
}

declare module "@hyper/core" {
  interface AppContext {
    readonly cron?: CronRegistry
  }
}

const PRESETS: Readonly<Record<string, string>> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
}

const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
}

const DOW_NAMES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
}

const MAX_TIMEOUT_MS = 2_147_483_647 // 32-bit signed int timer clamp

function parseIntervalMs(raw: string): number {
  const m = /^(\d+)(ms|s|m|h|d)$/i.exec(raw.trim())
  if (!m?.[1] || !m[2]) {
    throw new Error(
      `@hyper/cron: invalid @every duration "${raw}". ` +
        'Fix: use `<n>(ms|s|m|h|d)` such as `"@every 30s"` or `"@every 5m"`.',
    )
  }
  const n = Number(m[1])
  if (!Number.isFinite(n) || n <= 0) {
    throw new Error(`@hyper/cron: @every duration must be > 0, got "${raw}".`)
  }
  const unit = m[2].toLowerCase()
  if (unit === "ms") return n
  if (unit === "s") return n * 1_000
  if (unit === "m") return n * 60_000
  if (unit === "h") return n * 3_600_000
  return n * 86_400_000
}

function parseAtom(
  raw: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  wrapSevenToZero?: boolean,
): number {
  const upper = raw.toUpperCase()
  if (names && Object.prototype.hasOwnProperty.call(names, upper)) {
    return names[upper]!
  }
  if (!/^\d+$/.test(raw)) {
    throw new Error(`@hyper/cron: invalid field token "${raw}".`)
  }
  let n = Number(raw)
  if (wrapSevenToZero && n === 7) n = 0
  if (n < min || n > max) {
    throw new Error(`@hyper/cron: value ${n} out of range [${min}..${max}].`)
  }
  return n
}

function parseFieldBigMask(
  field: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  wrapSevenToZero?: boolean,
): bigint {
  let mask = 0n
  const parts = field.split(",")
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!.trim()
    if (!part) throw new Error(`@hyper/cron: empty list item in field "${field}".`)
    const slash = part.indexOf("/")
    const rangePart = slash === -1 ? part : part.slice(0, slash)
    const stepStr = slash === -1 ? null : part.slice(slash + 1)
    let step = 1
    if (stepStr !== null) {
      if (!/^\d+$/.test(stepStr)) {
        throw new Error(`@hyper/cron: invalid step "${stepStr}" in "${field}".`)
      }
      step = Number(stepStr)
      if (step <= 0) throw new Error(`@hyper/cron: step must be > 0 in "${field}".`)
    }

    let start: number
    let end: number
    if (rangePart === "*") {
      start = min
      end = max
    } else {
      const dash = rangePart.indexOf("-")
      if (dash === -1) {
        start = parseAtom(rangePart, min, max, names, wrapSevenToZero)
        end = stepStr !== null ? max : start
      } else {
        start = parseAtom(rangePart.slice(0, dash), min, max, names, wrapSevenToZero)
        end = parseAtom(rangePart.slice(dash + 1), min, max, names, wrapSevenToZero)
        // Sunday is both 0 and 7, so `MON-SUN` and `5-7` end at 7.
        if (wrapSevenToZero && end === 0 && start > 0) end = 7
        if (end < start) {
          throw new Error(`@hyper/cron: descending range "${rangePart}" in "${field}".`)
        }
      }
    }

    for (let v = start; v <= end; v += step) {
      const bit = wrapSevenToZero && v === 7 ? 0 : v
      mask |= 1n << BigInt(bit)
    }
  }
  return mask
}

interface WallParts {
  readonly year: number
  readonly month: number
  readonly day: number
  readonly hour: number
  readonly minute: number
  readonly second: number
  readonly dow: number
}

const FORMATTER_CACHE = new Map<string, Intl.DateTimeFormat>()
const WEEKDAY_SHORT: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

function getTzFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = FORMATTER_CACHE.get(timezone)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
      weekday: "short",
      hourCycle: "h23",
    })
    FORMATTER_CACHE.set(timezone, fmt)
  }
  return fmt
}

function getWallParts(date: Date, timezone?: string): WallParts {
  if (!timezone) {
    return {
      year: date.getFullYear(),
      month: date.getMonth() + 1,
      day: date.getDate(),
      hour: date.getHours(),
      minute: date.getMinutes(),
      second: date.getSeconds(),
      dow: date.getDay(),
    }
  }
  if (timezone === "UTC" || timezone === "Etc/UTC") {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
      dow: date.getUTCDay(),
    }
  }
  const parts = getTzFormatter(timezone).formatToParts(date)
  let year = 0
  let month = 1
  let day = 1
  let hour = 0
  let minute = 0
  let second = 0
  let dow = 0
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!
    if (p.type === "year") year = Number(p.value)
    else if (p.type === "month") month = Number(p.value)
    else if (p.type === "day") day = Number(p.value)
    else if (p.type === "hour") hour = Number(p.value) % 24
    else if (p.type === "minute") minute = Number(p.value)
    else if (p.type === "second") second = Number(p.value)
    else if (p.type === "weekday") dow = WEEKDAY_SHORT[p.value] ?? 0
  }
  return { year, month, day, hour, minute, second, dow }
}

/**
 * Parse a 5-field, 6-field, preset, or `@every <duration>` cron expression
 * into a pre-compiled bitmask schedule.
 */
export function parseCron(expression: string): CronSchedule {
  const trimmed = expression.trim()
  if (!trimmed) {
    throw new Error("@hyper/cron: schedule expression cannot be empty.")
  }

  if (trimmed.toLowerCase().startsWith("@every ")) {
    const intervalMs = parseIntervalMs(trimmed.slice(7))
    return {
      expression: trimmed,
      kind: "interval",
      intervalMs,
      nextRun(from: Date = new Date()): Date {
        return new Date(from.getTime() + intervalMs)
      },
    }
  }

  const expanded = PRESETS[trimmed.toLowerCase()] ?? trimmed
  const fields = expanded.split(/\s+/)
  if (fields.length !== 5 && fields.length !== 6) {
    throw new Error(
      `@hyper/cron: expected 5 or 6 cron fields, got ${fields.length} in "${expression}". ` +
        'Fix: use `"min hour dom mon dow"` (e.g. `"*/5 * * * *"`) or `"@every 30s"`.',
    )
  }

  const hasSeconds = fields.length === 6
  const secField = hasSeconds ? fields[0]! : "0"
  const minField = hasSeconds ? fields[1]! : fields[0]!
  const hourField = hasSeconds ? fields[2]! : fields[1]!
  const domField = hasSeconds ? fields[3]! : fields[2]!
  const monField = hasSeconds ? fields[4]! : fields[3]!
  const dowField = hasSeconds ? fields[5]! : fields[4]!

  const secMask = parseFieldBigMask(secField, 0, 59)
  const minMask = parseFieldBigMask(minField, 0, 59)
  const hourMask = Number(parseFieldBigMask(hourField, 0, 23))
  const domMask = Number(parseFieldBigMask(domField, 1, 31))
  const monMask = Number(parseFieldBigMask(monField, 1, 12, MONTH_NAMES))
  const dowMask = Number(parseFieldBigMask(dowField, 0, 7, DOW_NAMES, true))
  const domWild = domField === "*"
  const dowWild = dowField === "*"
  const stepMs = hasSeconds ? 1_000 : 60_000
  const fixedTime = !hourField.includes("*") && !minField.includes("*")

  const matchesDay = (dom: number, dow: number): boolean => {
    const domHit = (domMask & (1 << dom)) !== 0
    const dowHit = (dowMask & (1 << dow)) !== 0
    if (domWild && dowWild) return true
    if (domWild) return dowHit
    if (dowWild) return domHit
    // Standard Vixie cron semantics: when both dom and dow are restricted, either matches.
    return domHit || dowHit
  }

  return {
    expression: trimmed,
    kind: "cron",
    nextRun(from: Date = new Date(), timezone?: string): Date {
      // Advance to the next whole step boundary strictly after `from`.
      let ts = Math.floor(from.getTime() / stepMs) * stepMs + stepMs
      const limitTs = ts + 4 * 366 * 86_400_000 // 4-year search ceiling (covers leap days)

      while (ts <= limitTs) {
        const d = new Date(ts)
        const w = getWallParts(d, timezone)

        if ((monMask & (1 << w.month)) === 0 || !matchesDay(w.day, w.dow)) {
          // Go to the late evening first, then hour by hour: days can have 23 or 25 hours.
          const hours = Math.max(1, 21 - w.hour)
          ts += hours * 3_600_000 - w.minute * 60_000 - w.second * 1_000
          continue
        }
        if (fixedTime && w.minute === 0 && w.second === 0) {
          const previousHour = (w.hour + 23) % 24
          if ((hourMask & (1 << previousHour)) !== 0) {
            const before = getWallParts(new Date(ts - 1_000), timezone)
            if ((w.hour - before.hour + 24) % 24 === 2) return d
          }
        }
        if ((hourMask & (1 << w.hour)) === 0) {
          ts += (60 - w.minute) * 60_000 - w.second * 1_000
          continue
        }
        if ((minMask & (1n << BigInt(w.minute))) === 0n) {
          ts += (60 - w.second) * 1_000
          continue
        }
        if (hasSeconds && (secMask & (1n << BigInt(w.second))) === 0n) {
          ts += 1_000
          continue
        }
        if (fixedTime) {
          const hourAgo = getWallParts(new Date(ts - 3_600_000), timezone)
          if (hourAgo.hour === w.hour && hourAgo.minute === w.minute) {
            ts += stepMs
            continue
          }
        }
        return d
      }
      throw new Error(`@hyper/cron: no matching date found within 4 years for "${expression}".`)
    },
  }
}

/** Create a standalone controllable cron job. */
export function createCron(config: CronJobConfig): CronJob {
  const schedule = parseCron(config.schedule)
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

  const execute = async (): Promise<void> => {
    if (preventOverlap && inFlight > 0) {
      skipped += 1
      return
    }
    inFlight += 1
    runs += 1
    lastRunAt = new Date().toISOString()
    try {
      await config.run()
    } catch (err) {
      errors += 1
      await report(err)
    } finally {
      inFlight -= 1
    }
    if (reachedMax()) stop()
  }

  const scheduleNext = (after = new Date()): void => {
    if (!active) return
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
      // A run still going may be the last one allowed.
      if (reachedMax() && inFlight > 0) return
      void execute()
      // Timers can fire a little early, which must not schedule the same tick again.
      scheduleNext(new Date(Math.max(Date.now(), target.getTime())))
    }, waitMs)

    if (unref && typeof timer.unref === "function") {
      timer.unref()
    }
  }

  const start = (): void => {
    if (active) return
    active = true
    if (config.runOnInit) {
      void execute()
    }
    scheduleNext()
  }

  const stop = (): void => {
    active = false
    nextRunAt = null
    clearTimer()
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
  }
}

/**
 * Hyper plugin that registers and starts one or more cron jobs at boot,
 * exposing `ctx.cron` for status inspection, manual triggering, and shutdown.
 */
export function cron(jobs: CronJobConfig | readonly CronJobConfig[]): HyperPlugin {
  const configs = Array.isArray(jobs) ? jobs : [jobs]
  const jobMap = new Map<string, CronJob>()
  const jobList: CronJob[] = []

  for (let i = 0; i < configs.length; i++) {
    const cfg = configs[i]!
    if (jobMap.has(cfg.name)) {
      throw new Error(`@hyper/cron: duplicate job name "${cfg.name}".`)
    }
    const job = createCron(cfg)
    jobMap.set(cfg.name, job)
    jobList.push(job)
  }

  const registry: CronRegistry = {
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
    stopAll(): void {
      for (let i = 0; i < jobList.length; i++) {
        jobList[i]!.stop()
      }
    },
    status(): readonly CronJobStats[] {
      return jobList.map((j) => j.stats())
    },
  }

  return {
    name: "@hyper/cron",
    context() {
      return { cron: registry }
    },
    build() {
      for (let i = 0; i < configs.length; i++) {
        if (configs[i]!.autoStart !== false) {
          jobList[i]!.start()
        }
      }
    },
    dispose: registry.stopAll,
  }
}
