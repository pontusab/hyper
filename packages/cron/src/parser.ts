/**
 * Cron expression and `@every <duration>` parser producing pre-compiled bitmask tables.
 */

export const PRESETS: Readonly<Record<string, string>> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
}

export const MONTH_NAMES: Readonly<Record<string, number>> = {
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

export const DOW_NAMES: Readonly<Record<string, number>> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
}

const INTERVAL_MULTIPLIERS: Readonly<Record<string, number>> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
}

export interface ParsedCronFields {
  readonly hasSeconds: boolean
  readonly secMask: bigint
  readonly minMask: bigint
  readonly hourMask: number
  readonly domMask: number
  readonly monMask: number
  readonly dowMask: number
  readonly domWild: boolean
  readonly dowWild: boolean
  readonly stepMs: number
  readonly fixedTime: boolean
}

export function parseIntervalMs(raw: string): number {
  const m = /^(\d+)(ms|s|m|h|d)$/i.exec(raw.trim())
  if (!m?.[1] || !m[2]) {
    throw new Error(
      `@hyper/cron: invalid @every duration "${raw}". ` +
        'Fix: use `<n>(ms|s|m|h|d)` such as `"@every 30s"` or `"@every 5m"`.',
    )
  }
  const n = Number(m[1])
  const unit = m[2].toLowerCase()
  const multiplier = INTERVAL_MULTIPLIERS[unit]!
  const ms = n * multiplier
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    throw new Error(`@hyper/cron: @every duration must be a positive safe integer, got "${raw}".`)
  }
  return ms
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

export function parseFieldBigMask(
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

export function parseCronFields(expression: string, expanded: string): ParsedCronFields {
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

  return {
    hasSeconds,
    secMask: parseFieldBigMask(secField, 0, 59),
    minMask: parseFieldBigMask(minField, 0, 59),
    hourMask: Number(parseFieldBigMask(hourField, 0, 23)),
    domMask: Number(parseFieldBigMask(domField, 1, 31)),
    monMask: Number(parseFieldBigMask(monField, 1, 12, MONTH_NAMES)),
    dowMask: Number(parseFieldBigMask(dowField, 0, 7, DOW_NAMES, true)),
    domWild: domField === "*",
    dowWild: dowField === "*",
    stepMs: hasSeconds ? 1_000 : 60_000,
    fixedTime: !hourField.includes("*") && !minField.includes("*"),
  }
}
