/**
 * LogBuilder — one per request by default. Collects wide-event fields
 * and emits exactly one event when `finish()` is called.
 *
 * Child builders emit their own events but inherit parent fields.
 */

import { setSafeProp } from "./redact.ts"
import type { LogBuilder, LogDrain, LogEvent, LogLevel } from "./types.ts"

const LEVEL_ORDER: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
}

export interface BuilderOptions {
  readonly drains: readonly LogDrain[]
  readonly minLevel: LogLevel
  readonly clock: () => number
  readonly render: (event: LogEvent) => LogEvent
  readonly sample: (event: LogEvent) => boolean
  readonly parentFields?: Record<string, unknown>
  readonly scope?: string
}

let cachedIsoMs = -1
let cachedIsoStr = ""

function formatIsoCached(ms: number): string {
  if (ms === cachedIsoMs) return cachedIsoStr
  cachedIsoMs = ms
  cachedIsoStr = new Date(ms).toISOString()
  return cachedIsoStr
}

function assignSafe(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const k in source) {
    if (!Object.hasOwn(source, k)) continue
    setSafeProp(target, k, source[k])
  }
}

class LogBuilderImpl implements LogBuilder {
  readonly #opts: BuilderOptions
  readonly #fields: Record<string, unknown>
  #hintLevel: LogLevel = "info"
  #finished = false

  constructor(opts: BuilderOptions, fields: Record<string, unknown>) {
    this.#opts = opts
    this.#fields = fields
    if (opts.scope) fields.scope = opts.scope
  }

  /** A separate event with the fields so far. The request event still follows. */
  #event(level: LogLevel, msg: string, f: Record<string, unknown> | undefined): void {
    const merged: Record<string, unknown> = {}
    assignSafe(merged, this.#fields)
    if (f) assignSafe(merged, f)
    const event = createLogBuilder({ ...this.#opts, parentFields: merged })
    event.level(level).finish(msg)
  }

  #emit(msg: string | undefined): void {
    if (this.#finished) return
    this.#finished = true
    const level = this.#hintLevel
    const opts = this.#opts
    if (LEVEL_ORDER[level] < LEVEL_ORDER[opts.minLevel]) return
    const rawEvent: Record<string, unknown> = {
      ts: formatIsoCached(opts.clock()),
      level,
    }
    if (msg !== undefined) rawEvent.msg = msg
    const fields = this.#fields
    for (const k in fields) {
      if (!Object.hasOwn(fields, k)) continue
      if (k === "ts" || k === "level" || k === "msg") continue
      setSafeProp(rawEvent, k, fields[k])
    }
    let event: LogEvent
    try {
      event = opts.render(rawEvent as LogEvent)
      if (!opts.sample(event)) return
    } catch (e) {
      // A field that can't be read (a throwing getter) must not fail the request.
      event = { ts: rawEvent.ts as string, level, msg: msg ?? "", log_error: String(e) }
    }
    const drains = opts.drains
    for (let i = 0; i < drains.length; i++) {
      try {
        const p = drains[i]!.write(event)
        if (p && typeof (p as Promise<void>).catch === "function") {
          ;(p as Promise<void>).catch(() => {
            // Swallow drain errors to protect the request path.
          })
        }
      } catch {
        // Drains must not break the request pipeline.
      }
    }
  }

  set(f: Record<string, unknown>): LogBuilder {
    assignSafe(this.#fields, f)
    return this
  }

  level(l: LogLevel): LogBuilder {
    this.#hintLevel = l
    return this
  }

  child(scope: string): LogBuilder {
    const copied: Record<string, unknown> = {}
    assignSafe(copied, this.#fields)
    return createLogBuilder({
      drains: this.#opts.drains,
      minLevel: this.#opts.minLevel,
      clock: this.#opts.clock,
      render: this.#opts.render,
      sample: this.#opts.sample,
      parentFields: copied,
      scope,
    })
  }

  finish(msg?: string): void {
    this.#emit(msg)
  }

  info(msg: string, f?: Record<string, unknown>): void {
    this.#event("info", msg, f)
  }

  warn(msg: string, f?: Record<string, unknown>): void {
    this.#event("warn", msg, f)
  }

  error(msg: string, f?: Record<string, unknown>): void {
    this.#event("error", msg, f)
  }
}

export function createLogBuilder(opts: BuilderOptions): LogBuilder {
  const fields: Record<string, unknown> = {}
  if (opts.parentFields) assignSafe(fields, opts.parentFields)
  return new LogBuilderImpl(opts, fields)
}
