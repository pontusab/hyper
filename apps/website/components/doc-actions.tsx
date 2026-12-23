"use client"

import { track } from "@vercel/analytics"
import { ArrowUpRight, Check, Copy } from "lucide-react"
import { useState } from "react"
import { AudienceToggle } from "./audience-context"

export function DocActions({
  markdown,
  mdHref,
}: {
  readonly markdown: string
  readonly mdHref: string
}) {
  const [copied, setCopied] = useState(false)

  const copyMarkdown = async () => {
    try {
      await navigator.clipboard.writeText(markdown)
      track("copy_markdown", {
        mdHref,
        path: window.location.pathname,
      })
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard unavailable
    }
  }

  return (
    <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
      <AudienceToggle size="sm" />
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={copyMarkdown}
          className="inline-flex cursor-pointer items-center gap-1.5 border border-white/10 bg-bg-deep px-2.5 py-1 font-mono text-[11px] text-zinc-300 transition-colors hover:border-white/25 hover:text-white"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-white" />
              <span className="text-white">Copied Markdown</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3 text-zinc-400" />
              <span>Copy Markdown</span>
            </>
          )}
        </button>
        <a
          href={mdHref}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1 border border-white/10 bg-bg-deep px-2.5 py-1 font-mono text-[11px] text-zinc-400 transition-colors hover:border-white/25 hover:text-white"
        >
          <span>.md</span>
          <ArrowUpRight className="h-3 w-3" />
        </a>
      </div>
    </div>
  )
}
