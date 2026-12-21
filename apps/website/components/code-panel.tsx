"use client"

import { Check, Copy } from "lucide-react"
import { useState } from "react"

export interface CodePanelProps {
  readonly code: string
  readonly filename?: string
  readonly running?: string
}

const TOKEN_RE =
  /(\/\/[^\n]*|#[^\n]*)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)|\b(import|export|default|from|const|let|var|return|async|await|new|function|yield|type|interface|true|false|null)\b|\b(Hyper|Bun|Response|z|v|ok|created|notFound)\b/g

function highlightLine(line: string): React.ReactNode[] {
  const parts: React.ReactNode[] = []
  let last = 0
  TOKEN_RE.lastIndex = 0
  let match: RegExpExecArray | null = TOKEN_RE.exec(line)
  let key = 0

  while (match !== null) {
    if (match.index > last) {
      parts.push(line.slice(last, match.index))
    }
    const [full, comment, str, kw, ident] = match
    if (comment) {
      parts.push(
        <span key={key++} className="text-zinc-600">
          {comment}
        </span>,
      )
    } else if (str) {
      parts.push(
        <span key={key++} className="text-zinc-300">
          {str}
        </span>,
      )
    } else if (kw) {
      parts.push(
        <span key={key++} className="text-zinc-400">
          {kw}
        </span>,
      )
    } else if (ident) {
      parts.push(
        <span key={key++} className="font-medium text-white">
          {ident}
        </span>,
      )
    } else {
      parts.push(full)
    }
    last = match.index + full.length
    match = TOKEN_RE.exec(line)
  }

  if (last < line.length) {
    parts.push(line.slice(last))
  }
  return parts
}

export function CodePanel({ code, filename, running }: CodePanelProps) {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard unavailable
    }
  }

  const lines = code.split("\n")

  return (
    <div className="overflow-hidden border border-white/[0.045] bg-[#060606]">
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

      <pre className="overflow-x-auto px-4 py-4 font-mono text-[12.5px] leading-[1.65] text-zinc-200">
        <code>
          {lines.map((line, i) => (
            <div key={i} className="min-h-[1.65em]">
              {highlightLine(line)}
            </div>
          ))}
        </code>
      </pre>

      {running ? (
        <div className="border-t border-white/[0.035] bg-white/[0.015] px-4 py-2 font-mono text-[11px] text-zinc-500">
          → {running}
        </div>
      ) : null}
    </div>
  )
}
