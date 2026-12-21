"use client"

import { Check, Copy } from "lucide-react"
import { useState } from "react"

export const CREATE_CMD = "bun create hyper app"

export function CreateCommand({
  command = CREATE_CMD,
  className = "",
}: {
  readonly command?: string
  readonly className?: string
}) {
  const [copied, setCopied] = useState(false)

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      // Clipboard unavailable in restricted contexts
    }
  }

  return (
    <button
      type="button"
      onClick={copyCommand}
      aria-label={copied ? "Command copied" : `Copy command: ${command}`}
      className={`group flex min-h-11 w-full cursor-pointer items-center justify-between gap-4 border border-white/6 bg-black/75 px-4 py-2 text-left font-mono text-[13px] text-zinc-200 backdrop-blur-md transition-colors hover:border-white/12 hover:text-white ${className}`}
    >
      <span className="flex items-center gap-2">
        <span className="text-zinc-500">$</span>
        <span>{command}</span>
      </span>
      <span className="text-zinc-500 transition-colors group-hover:text-white">
        {copied ? <Check className="size-3.5 text-white" /> : <Copy className="size-3.5" />}
      </span>
    </button>
  )
}
