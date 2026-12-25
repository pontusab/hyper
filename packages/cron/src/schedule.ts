/**
 * Timezone-aware next-run computation with lazy bounded `Intl.DateTimeFormat` caching and DST handling.
 */

import { PRESETS, parseCronFields, parseIntervalMs } from "./parser.ts"

export interface CronSchedule {
  readonly expression: string
  readonly kind: "cron" | "interval"
  readonly intervalMs?: number
  /** Compute the next Date strictly after `from` (default: `new Date()`). */
  nextRun(from?: Date, timezone?: string): Date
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

const MAX_FORMATTER_CACHE = 128
let formatterCache: Map<string, Intl.DateTimeFormat> | null = null

const WEEKDAY_SHORT: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
}

export function getTzFormatter(timezone: string): Intl.DateTimeFormat {
  const cache = (formatterCache ??= new Map())
  let fmt = cache.get(timezone)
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
    if (cache.size >= MAX_FORMATTER_CACHE) {
      const oldest = cache.keys().next().value
      if (oldest !== undefined) cache.delete(oldest)
    }
    cache.set(timezone, fmt)
  }
  return fmt
}

export function validateTimezone(timezone: string): void {
  if (timezone === "UTC" || timezone === "Etc/UTC") return
  try {
    getTzFormatter(timezone)
  } catch {
    throw new Error(`@hyper/cron: invalid timezone "${timezone}".`)
  }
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

  const lower = trimmed.toLowerCase()
  const expanded = Object.hasOwn(PRESETS, lower) ? PRESETS[lower]! : trimmed
  const {
    hasSeconds,
    secMask,
    minMask,
    hourMask,
    domMask,
    monMask,
    dowMask,
    domWild,
    dowWild,
    stepMs,
    fixedTime,
  } = parseCronFields(expression, expanded)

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
