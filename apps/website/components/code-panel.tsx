import { CopyButton } from "./copy-button"

export interface CodePanelProps {
  readonly code: string
  readonly filename?: string
  readonly copyText?: string
}

export function CodePanel({ code, filename, copyText }: CodePanelProps) {
  return (
    <div className="overflow-hidden border border-white/4.5 bg-bg-deep">
      <div className="flex items-center justify-between border-b border-white/[0.035] px-4 py-2">
        <span className="font-mono text-[11px] text-zinc-500">{filename ?? "code"}</span>
        <CopyButton text={copyText ?? code} label="Copy code" filename={filename ?? "code"} />
      </div>

      <pre className="code-highlight overflow-x-auto px-4 py-4 text-[12.5px] leading-[1.65] text-zinc-200">
        <code className="code-highlight">{code}</code>
      </pre>
    </div>
  )
}
