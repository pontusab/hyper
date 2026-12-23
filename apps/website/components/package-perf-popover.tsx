"use client"

import { useEffect, useId, useRef, useState } from "react"
import type { PackagePerfMeta } from "@/lib/package-perf"
import type { PackagePerf, PackagePerfTier } from "../../../tools/registry-types"

function TierIcon({ tier }: { readonly tier: PackagePerfTier }) {
  switch (tier) {
    case "zero":
      return (
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 perf-tier-zero"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="square"
        >
          <path d="M2.5 8H6L8 5L10 11L12 8H13.5" />
        </svg>
      )
    case "sub-us":
      return (
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 perf-tier-sub"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="square"
        >
          <path d="M9.5 1.5L3.5 9H8L6.5 14.5L12.5 7H8Z" />
        </svg>
      )
    case "us":
      return (
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 perf-tier-us"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="square"
        >
          <path d="M3 11.5L2 9.5V6.5L4.5 3.5H11.5L14 6.5V9.5L13 11.5H3ZM8 9.5L11.5 5.5" />
        </svg>
      )
    case "route":
      return (
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 perf-tier-route"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="square"
        >
          <path d="M3 3.5V12.5M3 8H9L12.5 4.5M9 8L12.5 11.5" />
        </svg>
      )
    case "io":
      return (
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          className="h-3.5 w-3.5 shrink-0 perf-tier-io"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="square"
        >
          <path d="M2.5 5.5H12.5M10 3L12.5 5.5L10 8M13.5 10.5H3.5M6 8L3.5 10.5L6 13" />
        </svg>
      )
  }
}

function scopeLabel(perf: PackagePerf): string {
  switch (perf.scope) {
    case "hot-path":
      return perf.standalone ? "CORE RUNTIME" : "HOT PATH"
    case "boot":
      return "BOOT ONLY"
    case "dev":
      return "DEV / CLIENT"
    case "route":
      return "ROUTE SCOPED"
    case "io":
      return "NETWORK I/O"
  }
}

function formatTriggerLatency(perf: PackagePerf): string {
  if (perf.tier === "zero") return "0 µs"
  if (perf.tier === "io") return "I/O"
  if (perf.tier === "route") return "route"
  const us = perf.runtime.overheadUs
  if (us === null) return perf.scope
  if (perf.standalone) return `${us} µs`
  if (us < 0.05) return "<0.05 µs"
  return `+${us} µs`
}

function formatDetailLatency(perf: PackagePerf, meta: PackagePerfMeta): string {
  if (perf.tier === "zero") return "0 µs/req"
  if (perf.tier === "io") return "Network I/O"
  if (perf.tier === "route") return "Matched routes only"
  const us = perf.runtime.overheadUs
  if (us === null) return perf.scope
  if (perf.standalone) {
    const mRps = (meta.coreBaseline.rps / 1_000_000).toFixed(2)
    return `${us} µs/req · ${mRps}M/s`
  }
  if (us < 0.05) return "<0.05 µs/req"
  return `+${us} µs/req`
}

function formatBundleTrigger(perf: PackagePerf): string {
  const { minKb } = perf.bundle
  if (minKb === 0) return "0 B"
  return `${perf.standalone ? "" : "+"}${minKb} KB`
}

function formatDepsValue(perf: PackagePerf): string {
  const { externalDeps, peerSdks } = perf.bundle
  if (externalDeps === 0) return "0 runtime"
  if (peerSdks && peerSdks.length > 0) {
    return `${externalDeps} peer · ${peerSdks.join(", ")}`
  }
  return `${externalDeps} ${externalDeps === 1 ? "peer" : "peers"}`
}

export function PackagePerfPopover({
  perf,
  meta,
}: {
  readonly perf: PackagePerf
  readonly meta: PackagePerfMeta
}) {
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const closeTimerRef = useRef<number | null>(null)
  const popoverId = useId()

  const cancelClose = () => {
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current)
      closeTimerRef.current = null
    }
  }

  const scheduleClose = () => {
    if (pinned) return
    cancelClose()
    closeTimerRef.current = window.setTimeout(() => {
      setOpen(false)
      closeTimerRef.current = null
    }, 110)
  }

  useEffect(() => {
    return () => {
      if (closeTimerRef.current !== null) {
        window.clearTimeout(closeTimerRef.current)
      }
    }
  }, [])

  useEffect(() => {
    if (!open) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false)
        setPinned(false)
      }
    }
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false)
        setPinned(false)
      }
    }
    window.addEventListener("keydown", onKeyDown)
    window.addEventListener("pointerdown", onPointerDown)
    return () => {
      window.removeEventListener("keydown", onKeyDown)
      window.removeEventListener("pointerdown", onPointerDown)
    }
  }, [open])

  const triggerLatency = formatTriggerLatency(perf)
  const triggerBundle = formatBundleTrigger(perf)

  return (
    <div
      ref={rootRef}
      className="relative inline-flex"
      onMouseEnter={() => {
        cancelClose()
        setOpen(true)
      }}
      onMouseLeave={scheduleClose}
      onFocus={() => {
        cancelClose()
        setOpen(true)
      }}
      onBlur={(e) => {
        if (!pinned && !rootRef.current?.contains(e.relatedTarget as Node | null)) {
          setOpen(false)
        }
      }}
    >
      <button
        type="button"
        aria-expanded={open}
        aria-controls={popoverId}
        aria-label={`Performance impact: ${triggerLatency}, ${triggerBundle}`}
        onClick={() => {
          cancelClose()
          setPinned((prev) => {
            const next = !prev
            setOpen(next)
            return next
          })
        }}
        className="perf-trigger inline-flex cursor-pointer items-center gap-1.5 border border-white/10 bg-bg-deep px-2 py-0.5 font-mono text-[11px] leading-tight text-zinc-300 tabular-nums transition-colors hover:border-white/25 hover:text-white focus-visible:border-white/35 focus-visible:text-white focus-visible:outline-none"
      >
        <TierIcon tier={perf.tier} />
        <span>{triggerLatency}</span>
        <span aria-hidden="true" className="text-zinc-600">
          ·
        </span>
        <span className="text-zinc-400">{triggerBundle}</span>
      </button>

      {open ? (
        <div
          id={popoverId}
          role="region"
          aria-label="Package performance breakdown"
          className="perf-popover absolute top-full left-0 z-40 mt-2 w-[272px] border border-white/14 bg-[#0b0b0b] shadow-[0_14px_38px_rgba(0,0,0,0.75)] sm:left-0"
        >
          <div className="flex items-center justify-between border-b border-white/8 px-3 py-2">
            <span className="inline-flex items-center gap-1.5 font-mono text-[10px] font-medium tracking-[0.09em] text-zinc-200 uppercase">
              <TierIcon tier={perf.tier} />
              <span>{scopeLabel(perf)}</span>
            </span>
            <span className="font-mono text-[10px] text-zinc-500 tabular-nums">
              {perf.standalone ? "standalone" : "vs core"}
            </span>
          </div>

          <dl className="divide-y divide-white/6 px-3 font-mono text-[11px] tabular-nums">
            <div className="flex items-baseline justify-between gap-3 py-2">
              <dt className="text-zinc-500">Latency</dt>
              <dd className="text-right text-zinc-100">{formatDetailLatency(perf, meta)}</dd>
            </div>
            <div className="flex items-baseline justify-between gap-3 py-2">
              <dt className="text-zinc-500">Bundle</dt>
              <dd className="text-right text-zinc-100">
                {perf.bundle.minKb === 0 ? (
                  "0 B"
                ) : (
                  <>
                    <span>{formatBundleTrigger(perf)}</span>
                    <span className="ml-1.5 text-[10px] text-zinc-500">
                      ({perf.bundle.gzipKb} KB gz)
                    </span>
                  </>
                )}
              </dd>
            </div>
            <div className="flex items-baseline justify-between gap-3 py-2">
              <dt className="text-zinc-500">Deps</dt>
              <dd className="truncate text-right text-zinc-200" title={formatDepsValue(perf)}>
                {formatDepsValue(perf)}
              </dd>
            </div>
          </dl>
        </div>
      ) : null}
    </div>
  )
}
