import Link from "next/link"
import type { ComponentPropsWithoutRef, ReactElement, ReactNode } from "react"
import { AgentOnly, AgentToolSetup, HumanOnly } from "./audience-blocks"
import { AudienceToggle } from "./audience-context"
import { BenchmarkTable, ReactBenchmarkTable } from "./benchmark-table"
import { CodePanel } from "./code-panel"
import { CreateCommand } from "./create-command"

interface CodeChildProps {
  readonly className?: string
  readonly children?: ReactNode
  readonly "data-title"?: string
}

const LANG_LABELS: Record<string, string> = {
  ts: "TypeScript",
  tsx: "TSX",
  js: "JavaScript",
  json: "JSON",
  bash: "Terminal",
  sh: "Terminal",
  shell: "Terminal",
  dockerfile: "Dockerfile",
  sql: "SQL",
  yaml: "YAML",
}

function MdxPre({ children }: ComponentPropsWithoutRef<"pre">) {
  const child = children as ReactElement<CodeChildProps> | undefined
  const props = child?.props
  const raw = typeof props?.children === "string" ? props.children : ""
  const code = raw.replace(/\n$/, "")
  const langMatch = /language-([\w-]+)/.exec(props?.className ?? "")
  const lang = langMatch?.[1]?.toLowerCase() ?? ""
  const title = props?.["data-title"]
  const filename = title || LANG_LABELS[lang] || lang || "code"

  return (
    <div className="my-6">
      <CodePanel code={code} filename={filename} />
    </div>
  )
}

function MdxLink({ href = "", children, ...rest }: ComponentPropsWithoutRef<"a">) {
  if (href.startsWith("/") || href.startsWith("#")) {
    return (
      <Link href={href} {...rest}>
        {children}
      </Link>
    )
  }
  return (
    <a href={href} target="_blank" rel="noreferrer" {...rest}>
      {children}
    </a>
  )
}

function MdxTable({ children, ...rest }: ComponentPropsWithoutRef<"table">) {
  return (
    <div className="my-6 overflow-x-auto border border-white/6">
      <table {...rest}>{children}</table>
    </div>
  )
}

export function Callout({
  title,
  tone = "note",
  children,
}: {
  readonly title?: string
  readonly tone?: "note" | "warn"
  readonly children: ReactNode
}) {
  const accent = tone === "warn" ? "border-l-amber-400/80" : "border-l-[#4f8fff]"
  return (
    <aside
      className={`my-6 border border-white/6 border-l-2 ${accent} bg-bg-deep px-4 py-3.5 text-sm leading-relaxed text-zinc-300`}
    >
      {title ? (
        <div className="mb-1.5 font-mono text-[11px] font-medium tracking-[0.08em] text-white uppercase">
          {title}
        </div>
      ) : null}
      <div className="[&>p]:my-0 [&>p+p]:mt-2">{children}</div>
    </aside>
  )
}

export const mdxComponents = {
  pre: MdxPre,
  a: MdxLink,
  table: MdxTable,
  Callout,
  CodePanel,
  CreateCommand,
  HumanOnly,
  AgentOnly,
  AgentToolSetup,
  AudienceToggle,
  BenchmarkTable,
  ReactBenchmarkTable,
}
