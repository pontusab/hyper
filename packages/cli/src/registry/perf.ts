/**
 * Terse dev-focused formatting helpers for `PackagePerf` in CLI output
 * (`hyper add <pkg> --info` and `hyper list`).
 */

import type { PackagePerf } from "./types.ts"

function formatKb(kb: number, standalone?: boolean): string {
  if (kb === 0) return "0 KB"
  const prefix = standalone ? "" : "+"
  return `${prefix}${kb} KB`
}

function formatDeps(perf: PackagePerf): string {
  const { externalDeps, peerSdks } = perf.bundle
  if (externalDeps === 0) return "0 deps"
  if (peerSdks && peerSdks.length > 0) {
    return `${externalDeps} peer (${peerSdks.join(", ")})`
  }
  return `${externalDeps} ${externalDeps === 1 ? "peer" : "peers"}`
}

/** Compact single-cell label for `hyper list` tables (e.g. `0 µs`, `+0.34 µs`, `I/O`). */
export function formatPerfImpact(perf: PackagePerf | undefined): string {
  if (!perf) return ""
  if (perf.tier === "zero") return "0 µs"
  if (perf.tier === "io") return "I/O"
  if (perf.tier === "route") return "route"
  const us = perf.runtime.overheadUs
  if (us === null) return perf.scope
  if (perf.standalone) return `${us} µs`
  if (us < 0.05) return "<0.05 µs"
  return `+${us} µs`
}

/** Terse one-line breakdown for `hyper add <pkg> --info`. */
export function formatPerfLine(perf: PackagePerf): string {
  const latency =
    perf.tier === "zero"
      ? `0 µs/req (${perf.scope})`
      : perf.tier === "io"
        ? "network I/O"
        : perf.tier === "route"
          ? "route-scoped"
          : perf.runtime.overheadUs === null
            ? perf.scope
            : perf.standalone
              ? `${perf.runtime.overheadUs} µs/req`
              : perf.runtime.overheadUs < 0.05
                ? "<0.05 µs/req"
                : `+${perf.runtime.overheadUs} µs/req`

  const bundle =
    perf.bundle.minKb === 0
      ? "0 B"
      : `${formatKb(perf.bundle.minKb, perf.standalone)} min (${perf.bundle.gzipKb} KB gz)`

  return `${latency} · ${bundle} · ${formatDeps(perf)}`
}
