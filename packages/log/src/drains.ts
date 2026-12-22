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

import { appendFile } from "node:fs/promises"
import type { LogDrain, LogEvent } from "./types.ts"

export function stdoutDrain(): LogDrain {
  const encoder = new TextEncoder()
  return {
    name: "stdout",
    write(event) {
      const line = `${JSON.stringify(event)}\n`
      if (typeof Bun !== "undefined" && typeof Bun.write === "function") {
        Bun.write(Bun.stdout, line).catch(() => {})
      } else {
        process.stdout.write(encoder.encode(line))
      }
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

export function fileDrain(path: string): LogDrain {
  let pending = ""
  let writing: Promise<void> | null = null
  const writeAll = async (): Promise<void> => {
    try {
      while (pending !== "") {
        const chunk = pending
        pending = ""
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
      pending += `${JSON.stringify(event)}\n`
      return flush()
    },
    flush,
    close: flush,
  }
}

export interface AxiomDrainConfig {
  readonly dataset: string
  readonly token: string
  readonly endpoint?: string
  readonly batchSize?: number
  readonly flushIntervalMs?: number
}

export function axiomDrain(cfg: AxiomDrainConfig): LogDrain {
  const endpoint = cfg.endpoint ?? `https://api.axiom.co/v1/datasets/${cfg.dataset}/ingest`
  const batchSize = cfg.batchSize ?? 100
  const flushMs = cfg.flushIntervalMs ?? 1000
  let buf: LogEvent[] = []
  let timer: ReturnType<typeof setTimeout> | null = null

  const sending = new Set<Promise<void>>()

  const send = async (batch: readonly LogEvent[]): Promise<void> => {
    try {
      await fetch(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-ndjson",
          authorization: `Bearer ${cfg.token}`,
        },
        body: batch.map((e) => JSON.stringify(e)).join("\n"),
      })
    } catch {
      // Drop on network error; logs are best-effort.
    }
  }

  /** Also waits for batches already on their way, or an exiting process would cut them off. */
  const flush = async (): Promise<void> => {
    if (buf.length > 0) {
      const batch = send(takeBatch())
      sending.add(batch)
      void batch.then(() => sending.delete(batch))
    }
    await Promise.all(sending)
  }

  const takeBatch = (): LogEvent[] => {
    const batch = buf
    buf = []
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    return batch
  }

  return {
    name: `axiom:${cfg.dataset}`,
    write(event) {
      buf.push(event)
      if (buf.length >= batchSize) {
        flush()
        return
      }
      if (!timer) timer = setTimeout(flush, flushMs)
    },
    flush,
    close: flush,
  }
}
