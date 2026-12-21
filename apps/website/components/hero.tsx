"use client"

import { useCallback, useState } from "react"
import { CreateCommand } from "./create-command"
import { HeroHeadlineElectric } from "./hero-headline-electric"
import { HyperHeroGpu, MARK_RASTER } from "./hyper-hero-gpu"

/** Ink bounding box of the wordmark inside the MARK_RASTER canvas (Inter Black). */
const MARK_BOX = { x: 297, y: 92, width: 1012, height: 218 } as const

/**
 * Server-rendered wordmark, visible from first paint. The WebGPU particle version is drawn
 * over the same box and this fades out once it is running; without WebGPU it simply stays.
 */
function HyperWordmark({ hidden }: { readonly hidden: boolean }) {
  return (
    <svg
      viewBox={`${MARK_BOX.x} ${MARK_BOX.y} ${MARK_BOX.width} ${MARK_BOX.height}`}
      role="img"
      aria-label="Hyper"
      className={`h-full w-full overflow-visible transition-opacity duration-300 ${
        hidden ? "opacity-0" : "opacity-100"
      }`}
    >
      <text
        transform={`matrix(1 0 ${MARK_RASTER.skew} 1 ${MARK_RASTER.width / 2} ${MARK_RASTER.height / 2})`}
        fontSize={MARK_RASTER.fontSize}
        fontWeight={900}
        letterSpacing={MARK_RASTER.letterSpacing}
        textAnchor="middle"
        dominantBaseline="central"
        fill="#ffffff"
      >
        HYPER
      </text>
    </svg>
  )
}

export function Hero() {
  const [gpuReady, setGpuReady] = useState(false)
  const onGpuReady = useCallback(() => setGpuReady(true), [])

  return (
    <section className="relative flex min-h-[110svh] flex-col items-center justify-center overflow-hidden border-b border-white/[0.04] px-6 pt-24 pb-16">
      <HyperHeroGpu onReady={onGpuReady} />

      {/* One lockup: wordmark, headline, install command */}
      <div className="relative z-10 flex w-full max-w-4xl flex-col items-center text-center">
        <HeroHeadlineElectric />
        <div
          data-hero-mark
          className="w-[88%] max-w-[46rem]"
          style={{ aspectRatio: `${MARK_BOX.width} / ${MARK_BOX.height}` }}
        >
          <HyperWordmark hidden={gpuReady} />
        </div>

        <h1 className="mt-32 font-display text-[clamp(1.5rem,8vw,3.75rem)] leading-none font-medium tracking-[-0.045em] text-white sm:mt-48">
          Ship insanely fast APIs.
        </h1>

        <p className="mt-4 max-w-lg text-balance text-sm leading-relaxed text-zinc-400 sm:text-base">
          Built on Bun’s native HTTP server. Distributed as TypeScript source. Compiled into a
          single binary using AOT.
        </p>

        <CreateCommand className="mt-8 max-w-xs" />
      </div>
    </section>
  )
}
