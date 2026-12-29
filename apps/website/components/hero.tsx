"use client"

import Link from "next/link"
import { useState } from "react"
import { RUNTIME_MARKS, type RuntimeId } from "@/lib/runtime-marks"
import { CreateCommand } from "./create-command"
import { HeroHeadlineElectric } from "./hero-headline-electric"
import { MARK_HEIGHT, MARK_PATH, MARK_WIDTH } from "./hero-mark"
import { HyperHeroGpu } from "./hyper-hero-gpu"
import { MetallicButton } from "./metallic-button"

function RuntimeMention({ id, suffix }: { readonly id: RuntimeId; readonly suffix?: string }) {
  const mark = RUNTIME_MARKS[id]
  return (
    <span className="whitespace-nowrap">
      <Link href={mark.href} data-runtime={id} className="hero-runtime-link">
        <svg
          viewBox={mark.viewBox}
          aria-hidden="true"
          style={{ height: `${mark.heightEm}em` }}
          className="hero-runtime-icon inline-block w-auto shrink-0"
        >
          {mark.paths.map((p, idx) => (
            <path key={idx} d={p.d} fill={p.fill} fillRule={p.fillRule} />
          ))}
          {mark.ellipses?.map((e, idx) => (
            <ellipse key={idx} cx={e.cx} cy={e.cy} rx={e.rx} ry={e.ry} fill={e.fill} />
          ))}
        </svg>
        <span className="hero-runtime-label">{mark.name}</span>
      </Link>
      {suffix}
    </span>
  )
}

/**
 * Server-rendered wordmark, visible from first paint. The WebGPU particle version is drawn
 * over the same box and this fades out once it is running; without WebGPU it simply stays.
 */
function HyperWordmark({ hidden }: { readonly hidden: boolean }) {
  return (
    <svg
      viewBox={`0 0 ${MARK_WIDTH} ${MARK_HEIGHT}`}
      role="img"
      aria-label="Hyper"
      data-hero-wordmark=""
      className={`block h-full w-full motion-safe:transition-opacity motion-safe:duration-300 ${
        hidden ? "opacity-0 motion-safe:delay-150" : "opacity-100"
      }`}
    >
      <defs>
        <linearGradient id="hero-silver" x2="0" y2="1">
          <stop stopColor="#fff" />
          <stop offset="0.85" stopColor="#c6c9d0" />
          <stop offset="1" stopColor="#eef1f7" />
        </linearGradient>
      </defs>
      <path d={MARK_PATH} fill="url(#hero-silver)" />
    </svg>
  )
}

export function Hero() {
  const [gpuReady, setGpuReady] = useState(false)

  return (
    <section className="relative isolate flex min-h-[110svh] flex-col items-center justify-center overflow-hidden border-b border-white/4 bg-black px-6 pt-24 pb-16">
      <HyperHeroGpu ready={gpuReady} onReadyChange={setGpuReady} />
      <HeroHeadlineElectric />

      {/* One lockup: wordmark, headline, install command */}
      <div className="relative z-10 flex w-full max-w-4xl flex-col items-center text-center">
        <div
          data-hero-mark
          className="w-[76vw] max-w-184 sm:w-[70vw]"
          style={{ aspectRatio: `${MARK_WIDTH} / ${MARK_HEIGHT}` }}
        >
          <HyperWordmark hidden={gpuReady} />
        </div>

        <h1 className="mt-32 max-w-3xl text-balance font-display text-[clamp(1.5rem,5.2vw,3.5rem)] leading-[1.06] font-medium tracking-[-0.045em] text-white sm:mt-48">
          Build high-performance APIs with code you own.
        </h1>

        <p className="mt-5 max-w-lg text-balance text-sm leading-relaxed text-zinc-400 sm:text-base sm:leading-relaxed">
          Built on Web Standards, tuned for native speed on <RuntimeMention id="bun" suffix="," />{" "}
          <RuntimeMention id="node" suffix="," /> and <RuntimeMention id="cloudflare" suffix="." />
          <br className="hidden sm:inline" /> Add only what you need, copied straight into your
          repo.
        </p>

        <CreateCommand
          command="bun create hyper"
          location="hero"
          className="mt-8 max-w-sm sm:text-sm"
        />

        <div className="mt-3 grid w-full max-w-sm grid-cols-2 gap-2.5">
          <MetallicButton
            href="/docs"
            variant="primary"
            className="h-10 font-mono text-xs tracking-[0.03em]"
          >
            Documentation
          </MetallicButton>
          <MetallicButton
            href="/docs/packages"
            variant="secondary"
            className="h-10 font-mono text-xs tracking-[0.03em]"
          >
            Packages
          </MetallicButton>
        </div>
      </div>
    </section>
  )
}
