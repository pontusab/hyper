"use client"

import { Check, Copy } from "lucide-react"
import { useState } from "react"

export interface CodePanelProps {
  readonly code: string
  readonly filename?: string
  readonly copyText?: string
}

export function CodePanel({ code, filename, copyText }: CodePanelProps) {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(copyText ?? code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard unavailable
    }
  }

  return (
    <div className="overflow-hidden border border-white/4.5 bg-bg-deep">
      <div className="flex items-center justify-between border-b border-white/[0.035] px-4 py-2">
        <span className="font-mono text-[11px] text-zinc-500">{filename ?? "code"}</span>
        <button
          type="button"
          onClick={handleCopy}
          aria-label="Copy code"
          className="inline-flex cursor-pointer items-center gap-1 font-mono text-[11px] text-zinc-500 transition-colors hover:text-white"
        >
          {copied ? (
            <>
              <Check className="h-3 w-3 text-white" />
              <span className="text-white">Copied</span>
            </>
          ) : (
            <>
              <Copy className="h-3 w-3" />
              <span>Copy</span>
            </>
          )}
        </button>
      </div>

      <pre className="code-highlight overflow-x-auto px-4 py-4 text-[12.5px] leading-[1.65] text-zinc-200">
        <code className="code-highlight">{code}</code>
      </pre>
    </div>
  )
}
