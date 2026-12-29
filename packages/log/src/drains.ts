/**
 * Built-in drains.
 *
 * - `stdoutDrain()` — NDJSON to stdout (zero-dep, default).
 * - `memoryDrain()` — collects events for tests.
 * - `fileDrain(path)` — appends NDJSON lines to a file.
 * - `axiomDrain({ dataset, token })` — batched HTTP POST to Axiom.
 *
 * Drains are fire-and-forget. Errors are swallowed by the builder.
 */

import { platform } from "@hyper/core"
import type { LogDrain, LogEvent } from "./types.ts"

const DEFAULT_FILE_MAX_PENDING_BYTES = 4 * 1024 * 1024
const DEFAULT_AXIOM_MAX_QUEUE_SIZE = 10_000
const DEFAULT_AXIOM_MAX_IN_FLIGHT = 4
const DEFAULT_AXIOM_TIMEOUT_MS = 5_000

export function stdoutDrain(): LogDrain {
  if (typeof Bun !== "undefined" && typeof Bun.write === "function") {
    return {
      name: "stdout",
      write(event) {
        Bun.write(Bun.stdout, `${JSON.stringify(event)}\n`).catch(() => {})
      },
    }
  }
  if (typeof process !== "undefined" && typeof process.stdout?.write === "function") {
    let encoder: TextEncoder | null = null
    return {
      name: "stdout",
      write(event) {
        encoder ??= new TextEncoder()
        process.stdout.write(encoder.encode(`${JSON.stringify(event)}\n`))
      },
    }
  }
  return {
    name: "stdout",
    write(event) {
      console.log(JSON.stringify(event))
    },
  }
}

export function memoryDrain(): LogDrain & { readonly events: LogEvent[] } {
  const events: LogEvent[] = []
  return {
    name: "memory",
    events,
    write(event) {
      events.push(event)
    },
  }
}

export interface FileDrainConfig {
  /** Maximum buffered bytes held in memory while disk writes catch up. Default: 4 MiB. */
  readonly maxPendingBytes?: number
}

export function fileDrain(path: string, config: FileDrainConfig = {}): LogDrain {
  const maxPendingBytes = config.maxPendingBytes ?? DEFAULT_FILE_MAX_PENDING_BYTES
  if (!Number.isFinite(maxPendingBytes) || maxPendingBytes <= 0) {
    throw new Error("@hyper/log: fileDrain `maxPendingBytes` must be a positive number.")
  }

  let pending = ""
  let pendingBytes = 0
  let writing: Promise<void> | null = null

  const writeAll = async (): Promise<void> => {
    try {
      const { appendFile } = await import("node:fs/promises")
      while (pending !== "") {
        const chunk = pending
        pending = ""
        pendingBytes = 0
        await appendFile(path, chunk)
      }
    } finally {
      writing = null
    }
  }

  const flush = async (): Promise<void> => {
    if (pending !== "") writing ??= writeAll()
    await writing
  }

  return {
    name: `file:${path}`,
    write(event) {
      const line = `${JSON.stringify(event)}\n`
      const lineBytes = platform.utf8ByteLength(line)
      if (pendingBytes + lineBytes > maxPendingBytes) {
        return writing ?? undefined
      }
      pending += line
      pendingBytes += lineBytes
      return flush()
    },
    flush,
    close: flush,
    [Symbol.asyncDispose]: flush,
  }
}

export interface AxiomDrainConfig {
  readonly dataset: string
  readonly token: string
  readonly endpoint?: string
  readonly batchSize?: number
  readonly flushIntervalMs?: number
  /** Maximum queued events before new events are dropped. Default: 10000. */
  readonly maxQueueSize?: number
  /** Maximum concurrent HTTP ingest requests. Default: 4. */
  readonly maxInFlight?: number
  /** Per-request HTTP timeout in milliseconds. Default: 5000. */
  readonly timeoutMs?: number
}

export function axiomDrain(cfg: AxiomDrainConfig): LogDrain {
  if (!cfg.dataset || cfg.dataset.trim() === "") {
    throw new Error("@hyper/log: axiomDrain requires a non-empty `dataset`.")
  }
  if (!cfg.token || cfg.token.trim() === "") {
    throw new Error("@hyper/log: axiomDrain requires a non-empty `token`.")
  }

  const endpoint =
    cfg.endpoint ?? `https://api.axiom.co/v1/datasets/${encodeURIComponent(cfg.dataset)}/ingest`
  const batchSize = cfg.batchSize ?? 100
  const flushMs = cfg.flushIntervalMs ?? 1000
  const maxQueueSize = cfg.maxQueueSize ?? DEFAULT_AXIOM_MAX_QUEUE_SIZE
  const maxInFlight = cfg.maxInFlight ?? DEFAULT_AXIOM_MAX_IN_FLIGHT
  const timeoutMs = cfg.timeoutMs ?? DEFAULT_AXIOM_TIMEOUT_MS

  if (!Number.isInteger(batchSize) || batchSize <= 0) {
    throw new Error("@hyper/log: axiomDrain `batchSize` must be a positive integer.")
  }
  if (!Number.isInteger(maxQueueSize) || maxQueueSize <= 0) {
    throw new Error("@hyper/log: axiomDrain `maxQueueSize` must be a positive integer.")
  }
  if (!Number.isInteger(maxInFlight) || maxInFlight <= 0) {
    throw new Error("@hyper/log: axiomDrain `maxInFlight` must be a positive integer.")
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error("@hyper/log: axiomDrain `timeoutMs` must be a positive number.")
  }

  let buf: LogEvent[] = []
  let timer: ReturnType<typeof setTimeout> | null = null
  const sending = new Set<Promise<void>>()

  const clearScheduledTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }

  const takeBatch = (limit: number): LogEvent[] => {
    if (buf.length <= limit) {
      const batch = buf
      buf = []
      clearScheduledTimer()
      return batch
    }
    return buf.splice(0, limit)
  }

  const send = async (batch: readonly LogEvent[]): Promise<void> => {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-ndjson",
          authorization: `Bearer ${cfg.token}`,
        },
        body: batch.map((e) => JSON.stringify(e)).join("\n"),
        signal: AbortSignal.timeout(timeoutMs),
      })
      await res.body?.cancel().catch(() => {})
    } catch {
      // Drop on network error or timeout; logs are best-effort.
    }
  }

  const scheduleTimer = (): void => {
    if (timer !== null) return
    timer = setTimeout(() => {
      timer = null
      if (buf.length > 0 && sending.size < maxInFlight) {
        dispatch(takeBatch(batchSize))
      }
      if (buf.length > 0) scheduleTimer()
    }, flushMs)
    timer.unref?.()
  }

  const dispatch = (batch: readonly LogEvent[]): Promise<void> => {
    const p = send(batch).finally(() => {
      sending.delete(p)
      if (buf.length >= batchSize && sending.size < maxInFlight) {
        dispatch(takeBatch(batchSize))
      }
    })
    sending.add(p)
    return p
  }

  /** Also waits for batches already on their way, or an exiting process would cut them off. */
  const flush = async (): Promise<void> => {
    clearScheduledTimer()
    while (buf.length > 0) {
      if (sending.size >= maxInFlight) {
        await Promise.race(sending)
        continue
      }
      dispatch(takeBatch(batchSize))
    }
    while (sending.size > 0) {
      await Promise.all(sending)
    }
  }

  return {
    name: `axiom:${cfg.dataset}`,
    write(event) {
      if (buf.length >= maxQueueSize) return
      buf.push(event)
      if (buf.length >= batchSize) {
        if (sending.size < maxInFlight) {
          dispatch(takeBatch(batchSize))
        }
        return
      }
      scheduleTimer()
    },
    flush,
    close: flush,
    [Symbol.asyncDispose]: flush,
  }
}
