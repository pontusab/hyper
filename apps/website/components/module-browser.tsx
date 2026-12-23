"use client"

import { type ReactNode, useState } from "react"

interface Item {
  readonly name: string
  readonly category: string
  readonly card: ReactNode
}

const CATEGORIES = ["All", "API", "Security", "Integrations", "Performance", "Tools", "AI"] as const

export function ModuleBrowser({ items }: { readonly items: readonly Item[] }) {
  const [filter, setFilter] = useState<(typeof CATEGORIES)[number]>("All")
  const visible = items.filter((item) => filter === "All" || item.category === filter)

  return (
    <>
      <div className="mb-8 flex flex-wrap items-center justify-between gap-4 border-b border-white/6 pb-4">
        <fieldset className="flex flex-wrap items-center gap-1.5" aria-label="Filter packages">
          {CATEGORIES.map((category) => {
            const active = filter === category
            return (
              <button
                key={category}
                type="button"
                aria-pressed={active}
                onClick={() => setFilter(category)}
                className={`cursor-pointer px-3 py-1.5 font-mono text-xs transition-colors ${
                  active
                    ? "metal-tab-active"
                    : "border border-white/10 bg-bg-deep text-zinc-400 hover:border-white/25 hover:text-white"
                }`}
              >
                {category}
              </button>
            )
          })}
        </fieldset>
        <output className="font-mono text-xs text-zinc-500">
          {visible.length} {visible.length === 1 ? "package" : "packages"}
        </output>
      </div>

      <div className="module-catalog grid overflow-hidden border border-white/6 sm:grid-cols-2 xl:grid-cols-3">
        {visible.map(({ name, card }) => (
          <div key={name}>{card}</div>
        ))}
      </div>
    </>
  )
}
