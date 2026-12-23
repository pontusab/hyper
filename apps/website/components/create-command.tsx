"use client"

import { track } from "@vercel/analytics"
import { type PointerEvent, useRef, useState } from "react"

export const CREATE_CMD = "bun create hyper app"

export function trackCommandCopied(command: string, location: string) {
  track("copy_create_command", {
    command,
    location,
    path: window.location.pathname,
  })
}

export function CreateCommand({
  command = CREATE_CMD,
  location = "docs",
  className = "",
}: {
  readonly command?: string
  readonly location?: string
  readonly className?: string
}) {
  const [copied, setCopied] = useState(false)
  const buttonRef = useRef<HTMLButtonElement>(null)

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText(command)
      trackCommandCopied(command, location)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard unavailable in restricted contexts
    }
  }

  const handlePointerMove = (event: PointerEvent<HTMLButtonElement>) => {
    if (event.pointerType === "touch") return
    const el = buttonRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const x = ((event.clientX - rect.left) / rect.width) * 100
    const y = ((event.clientY - rect.top) / rect.height) * 100
    el.style.setProperty("--cmd-x", `${x.toFixed(1)}%`)
    el.style.setProperty("--cmd-y", `${y.toFixed(1)}%`)
  }

  const handlePointerLeave = () => {
    const el = buttonRef.current
    if (!el) return
    el.style.setProperty("--cmd-x", "50%")
    el.style.setProperty("--cmd-y", "50%")
  }

  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={copyCommand}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      data-copied={copied ? "true" : undefined}
      aria-label={copied ? "Command copied" : `Copy command: ${command}`}
      className={`create-cmd group flex min-h-11 w-full cursor-pointer items-center justify-center px-5 py-2.5 text-center font-mono text-[13px] ${className}`}
    >
      <span className="relative z-10 truncate tracking-[0.02em] text-zinc-200 transition-colors duration-150 group-hover:text-white">
        {copied ? <span className="text-white">Copied</span> : command}
      </span>
    </button>
  )
}
