"use client"

import { ArrowUpRight, X } from "lucide-react"
import { usePathname } from "next/navigation"
import { useEffect, useState } from "react"
import { SPONSOR_WORDMARKS } from "@/lib/sponsor-wordmarks"
import { FEATURED_SPONSORS } from "@/lib/sponsors"
import { CREATE_CMD, trackCommandCopied } from "./create-command"

const DISMISS_KEY = "hyper:get-started-banner:dismissed"

export function GetStartedBanner() {
  const pathname = usePathname()
  const [dismissed, setDismissed] = useState(true)
  const [visible, setVisible] = useState(false)
  const [copied, setCopied] = useState(false)

  const isHome = pathname === "/"
  const featuredSponsor = FEATURED_SPONSORS[0]
  const featuredWordmark = featuredSponsor ? SPONSOR_WORDMARKS[featuredSponsor.slug] : undefined

  useEffect(() => {
    if (isHome) return
    try {
      if (window.sessionStorage.getItem(DISMISS_KEY) === "1") return
    } catch {
      // sessionStorage unavailable in restricted contexts
    }
    setDismissed(false)
    const timer = window.setTimeout(() => setVisible(true), 450)
    return () => window.clearTimeout(timer)
  }, [isHome])

  if (isHome || dismissed) return null

  const dismiss = () => {
    setVisible(false)
    window.setTimeout(() => setDismissed(true), 220)
    try {
      window.sessionStorage.setItem(DISMISS_KEY, "1")
    } catch {
      // Ignore storage errors
    }
  }

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(CREATE_CMD)
      trackCommandCopied(CREATE_CMD, "docs-banner")
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard unavailable in restricted contexts
    }
  }

  return (
    <aside
      aria-label="Get started with Hyper"
      data-visible={visible ? "true" : "false"}
      className="get-started-banner fixed right-4 bottom-4 z-40 w-[320px] max-w-[calc(100vw-2rem)] sm:right-6 sm:bottom-6"
    >
      <div className="relative z-10 p-5">
        <div className="flex items-center justify-between">
          <span className="font-mono text-[10px] font-medium tracking-[0.14em] text-zinc-500 uppercase">
            Hyper
          </span>
          <button
            type="button"
            onClick={dismiss}
            aria-label="Dismiss banner"
            className="-mr-1 -mt-1 inline-flex h-6 w-6 cursor-pointer items-center justify-center text-zinc-500 transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </div>

        <p className="mt-2 font-display text-[17px] font-medium leading-[1.2] tracking-[-0.03em] text-white">
          Build insanely fast APIs.
        </p>
        <p className="mt-1.5 text-[12.5px] leading-[1.5] text-zinc-400">
          Built on Web Standards, tuned for native speed per runtime.
        </p>

        <button
          type="button"
          onClick={copyCommand}
          aria-label={copied ? "Command copied" : `Copy command: ${CREATE_CMD}`}
          className="mt-4 flex h-10 w-full cursor-pointer items-center justify-center border border-white/10 bg-black/80 px-4 text-center font-mono text-[12px] tracking-[0.02em] text-zinc-200 transition-colors hover:border-white/25 hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
        >
          {copied ? <span className="text-white">Copied</span> : CREATE_CMD}
        </button>

        {featuredSponsor ? (
          <a
            href={featuredSponsor.url}
            target="_blank"
            rel="noreferrer"
            title={
              featuredSponsor.tagline
                ? `${featuredSponsor.name} — ${featuredSponsor.tagline}`
                : featuredSponsor.name
            }
            aria-label={`Sponsored by ${featuredSponsor.name}`}
            className="group mt-3.5 flex items-center justify-between gap-2 border-t border-white/6 pt-3 text-zinc-400 transition-colors hover:text-white focus-visible:text-white focus-visible:outline-none"
          >
            <span className="font-mono text-[10px] tracking-[0.12em] text-zinc-500 uppercase transition-colors group-hover:text-zinc-400">
              Sponsored by
            </span>
            <span className="inline-flex items-center gap-1.5">
              {featuredWordmark ? (
                <svg
                  viewBox={featuredWordmark.viewBox}
                  aria-hidden="true"
                  fill="currentColor"
                  style={{ height: 14 }}
                  className="w-auto text-zinc-200 transition-colors group-hover:text-white"
                >
                  {featuredWordmark.paths.map((path, idx) => (
                    <path key={idx} d={path.d} fillRule={path.fillRule} />
                  ))}
                </svg>
              ) : (
                <span className="text-xs font-medium text-zinc-200 group-hover:text-white">
                  {featuredSponsor.name}
                </span>
              )}
              <ArrowUpRight className="link-arrow size-3 text-zinc-600 transition-colors group-hover:text-white" />
            </span>
          </a>
        ) : null}
      </div>
    </aside>
  )
}
