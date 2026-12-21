"use client"

import { Check, Copy, Sparkles, Terminal } from "lucide-react"
import { type ReactNode, useState } from "react"
import { AudienceToggle, useAudience } from "./audience-context"

export function HumanOnly({ children }: { readonly children: ReactNode }) {
  const { audience } = useAudience()
  if (audience !== "human") return null
  return <>{children}</>
}

export function AgentOnly({ children }: { readonly children: ReactNode }) {
  const { audience } = useAudience()
  if (audience !== "agent") return null
  return <>{children}</>
}

function CopyButton({
  text,
  label = "Copy",
  copiedLabel = "Copied",
}: {
  readonly text: string
  readonly label?: string
  readonly copiedLabel?: string
}) {
  const [copied, setCopied] = useState(false)

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1600)
    } catch {
      // Clipboard unavailable
    }
  }

  return (
    <button
      type="button"
      onClick={handleCopy}
      className="inline-flex cursor-pointer items-center gap-1.5 border border-white/12 bg-black px-2.5 py-1 font-mono text-[11px] text-zinc-200 transition-colors hover:border-white/30 hover:text-white"
    >
      {copied ? (
        <>
          <Check className="h-3 w-3 text-white" />
          <span>{copiedLabel}</span>
        </>
      ) : (
        <>
          <Copy className="h-3 w-3 text-zinc-400" />
          <span>{label}</span>
        </>
      )}
    </button>
  )
}

export function AgentPromptBox({
  title = "Prompt for your coding agent",
  prompt,
  hint,
}: {
  readonly title?: string
  readonly prompt: string
  readonly hint?: string
}) {
  return (
    <div className="my-6 overflow-hidden border border-[#4f8fff]/25 bg-bg-deep">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/6 bg-white/[0.02] px-4 py-2.5">
        <span className="inline-flex items-center gap-2 font-mono text-[11px] tracking-[0.06em] text-zinc-200 uppercase">
          <Sparkles className="h-3.5 w-3.5 text-[#4f8fff]" />
          {title}
        </span>
        <CopyButton text={prompt} label="Copy prompt" copiedLabel="Copied prompt" />
      </div>
      <pre className="overflow-x-auto px-4 py-4 font-mono text-[12.5px] leading-[1.65] whitespace-pre-wrap text-zinc-200">
        {prompt}
      </pre>
      {hint ? (
        <div className="border-t border-white/6 px-4 py-2 font-mono text-[11px] text-zinc-400">
          {hint}
        </div>
      ) : null}
    </div>
  )
}

const AGENT_TOOL_TABS = [
  {
    id: "cursor",
    label: "Cursor",
    command: "bunx hyper add agent-rules",
    note: "Installs AGENTS.md and .cursor/rules/hyper.md, plus add the hosted registry MCP in ~/.cursor/mcp.json:",
    snippetTitle: "~/.cursor/mcp.json",
    snippet: `{
  "mcpServers": {
    "hyper": { "url": "https://hyperjs.ai/mcp" }
  }
}`,
  },
  {
    id: "claude",
    label: "Claude Code",
    command: "claude mcp add --transport http hyper https://hyperjs.ai/mcp",
    note: "Claude Code reads AGENTS.md automatically (or import it from CLAUDE.md with @AGENTS.md). Also install project rules:",
    snippetTitle: "Terminal",
    snippet: `bunx hyper add agent-rules`,
  },
  {
    id: "codex",
    label: "Codex / Any Agent",
    command: "bunx hyper add agent-rules",
    note: "Point any coding agent at Hyper's machine-readable docs index and complete reference:",
    snippetTitle: "Agent URLs",
    snippet: `https://hyperjs.ai/llms.txt        # structured docs index
https://hyperjs.ai/llms-full.txt   # complete docs bundle
https://hyperjs.ai/mcp             # JSON-RPC 2.0 registry MCP`,
  },
] as const

export function AgentToolSetup() {
  const [activeId, setActiveId] = useState<(typeof AGENT_TOOL_TABS)[number]["id"]>("cursor")
  const active = AGENT_TOOL_TABS.find((t) => t.id === activeId) ?? AGENT_TOOL_TABS[0]

  return (
    <div className="my-6 overflow-hidden border border-white/8 bg-bg-deep">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/6 px-3 py-2">
        <div className="flex flex-wrap items-center gap-1">
          {AGENT_TOOL_TABS.map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveId(tab.id)}
              className={`cursor-pointer px-2.5 py-1 font-mono text-[11px] transition-colors ${
                tab.id === active.id
                  ? "metal-tab-active text-white"
                  : "text-zinc-400 hover:text-white"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
        <CopyButton text={active.snippet} label="Copy" />
      </div>
      <div className="space-y-3 px-4 py-4">
        <p className="m-0 text-xs leading-relaxed text-zinc-400">{active.note}</p>
        <div className="border border-white/6 bg-black">
          <div className="border-b border-white/6 px-3 py-1.5 font-mono text-[10px] text-zinc-500">
            {active.snippetTitle}
          </div>
          <pre className="overflow-x-auto px-3 py-3 font-mono text-[12px] leading-[1.6] text-zinc-200">
            {active.snippet}
          </pre>
        </div>
      </div>
    </div>
  )
}

function resolveInstallCommand(pkgName: string): string {
  if (pkgName === "create-hyper") return "bun create hyper my-api"
  if (pkgName === "cli") return "bun add -g @usehyper/cli"
  return `hyper add ${pkgName}`
}

function buildPackageAgentPrompt(pkgName: string, title: string, description: string): string {
  const mdUrl = `https://hyperjs.ai/docs/packages/${pkgName}.md`
  if (pkgName === "create-hyper") {
    return [
      "Scaffold a new Hyper API project and set up agent best practices:",
      "1. Run `bun create hyper my-api` and enter the project directory.",
      "2. Run `hyper add agent-rules` so AGENTS.md and .cursor/rules/hyper.md are present.",
      `3. Read ${mdUrl} and AGENTS.md before editing routes.`,
      "4. Keep `export default new Hyper()` in src/app.ts, validate inputs with Standard Schema, return via @hyper/core helpers (`ok`, `created`, `notFound`), and verify with `bun check && bun test`.",
    ].join("\n")
  }
  if (pkgName === "cli") {
    return [
      "Set up and use the Hyper CLI in this project:",
      "1. Install with `bun add -g @usehyper/cli` (or run via `bunx @usehyper/cli`).",
      `2. Read ${mdUrl} for available commands (\`hyper add\`, \`hyper routes\`, \`hyper build\`, \`hyper diff\`).`,
      "3. Run `hyper add agent-rules` if AGENTS.md is not yet present, then verify routes with `hyper routes` and `bun test`.",
    ].join("\n")
  }
  if (pkgName === "agent-rules") {
    return [
      "Install Hyper's official coding agent rules in this repository:",
      "1. Run `hyper add agent-rules` to install AGENTS.md and .cursor/rules/hyper.md.",
      `2. Read ${mdUrl} and AGENTS.md, then follow those conventions for all routes, plugins, validation, and tests.`,
      "3. Verify the project passes `bun check && bun test`.",
    ].join("\n")
  }

  return [
    `Add and wire ${title} into this Hyper app (${description}):`,
    `1. Run \`hyper add ${pkgName}\` (and \`hyper add agent-rules\` if AGENTS.md is missing).`,
    `2. Read the docs at ${mdUrl} (or call MCP tool \`getComponent({ name: "${pkgName}" })\` on https://hyperjs.ai/mcp) and inspect the installed source in \`src/hyper/${pkgName}/\`.`,
    `3. Wire \`${title}\` cleanly into \`src/app.ts\` following AGENTS.md conventions (strict security defaults, Standard Schema validation, @hyper/core response helpers).`,
    "4. Add or update an in-process test using `app.fetch(new Request(...))` and verify with `bun check && bun test`.",
  ].join("\n")
}

export function PackagesAudienceBar() {
  const { audience } = useAudience()
  const catalogPrompt = [
    "Discover and install Hyper components for this project:",
    "1. Read https://hyperjs.ai/llms.txt (or call `listComponents` / `searchComponent` on MCP server https://hyperjs.ai/mcp).",
    "2. Ensure `hyper add agent-rules` is installed so AGENTS.md and .cursor/rules/hyper.md are present.",
    "3. Install needed components with `hyper add <name>` and verify with `bun check && bun test`.",
  ].join("\n")

  return (
    <div className="mb-8 space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <AudienceToggle size="sm" />
        <span className="font-mono text-[11px] text-zinc-500">
          {audience === "agent"
            ? "Showing agent prompts across all package docs (saved)."
            : "Showing human install commands across all package docs (saved)."}
        </span>
      </div>
      {audience === "agent" ? (
        <AgentPromptBox
          title="Discover & install packages via coding agent"
          prompt={catalogPrompt}
          hint="Tip: every package page below includes a package-specific Agent prompt and .md URL."
        />
      ) : null}
    </div>
  )
}

export function PackageSetupCard({
  pkgName,
  title,
  description,
}: {
  readonly pkgName: string
  readonly title: string
  readonly description: string
}) {
  const { audience } = useAudience()
  const installCmd = resolveInstallCommand(pkgName)
  const agentPrompt = buildPackageAgentPrompt(pkgName, title, description)
  const mdUrl = `/docs/packages/${pkgName}.md`

  return (
    <section
      aria-label="Quick setup"
      className="mb-8 overflow-hidden border border-white/8 bg-bg-deep"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/6 bg-white/[0.015] px-4 py-2.5">
        <div className="inline-flex items-center gap-2 font-mono text-[11px] tracking-[0.06em] text-zinc-300 uppercase">
          {audience === "agent" ? (
            <>
              <Sparkles className="h-3.5 w-3.5 text-[#4f8fff]" />
              <span>Agent instructions</span>
            </>
          ) : (
            <>
              <Terminal className="h-3.5 w-3.5 text-zinc-400" />
              <span>Quick install</span>
            </>
          )}
        </div>
        <AudienceToggle size="sm" />
      </div>

      {audience === "agent" ? (
        <div className="p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <span className="text-xs text-zinc-400">
              Paste into Cursor, Claude Code, or Codex — preference is saved across all docs.
            </span>
            <CopyButton text={agentPrompt} label="Copy prompt" copiedLabel="Copied prompt" />
          </div>
          <pre className="overflow-x-auto border border-white/6 bg-black px-3.5 py-3 font-mono text-[12px] leading-[1.65] whitespace-pre-wrap text-zinc-200">
            {agentPrompt}
          </pre>
          <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-zinc-500">
            <a
              href={mdUrl}
              target="_blank"
              rel="noreferrer"
              className="transition-colors hover:text-white"
            >
              Raw Markdown: {mdUrl}
            </a>
            <a
              href="/mcp"
              target="_blank"
              rel="noreferrer"
              className="transition-colors hover:text-white"
            >
              MCP: /mcp
            </a>
            <a
              href="/llms.txt"
              target="_blank"
              rel="noreferrer"
              className="transition-colors hover:text-white"
            >
              Index: /llms.txt
            </a>
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
          <code className="font-mono text-[13px] text-zinc-100">
            <span className="mr-2 text-zinc-500">$</span>
            {installCmd}
          </code>
          <CopyButton text={installCmd} label="Copy command" />
        </div>
      )}
    </section>
  )
}
