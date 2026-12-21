"use client"

import { type ReactNode, useState } from "react"

interface Item {
  readonly name: string
  readonly category: string
  readonly card: ReactNode
}

export function ModuleBrowser({ items }: { readonly items: readonly Item[] }) {
  const [filter, setFilter] = useState("All")
  const visible = items.filter((item) => filter === "All" || item.category === filter)

  return (
    <>
      <div className="home-heading">
        <h1>Registry.</h1>
        <fieldset className="home-tabs" aria-label="Filter registry">
          {["All", "API", "Security", "Performance", "Tools", "AI"].map((category) => (
            <button
              key={category}
              type="button"
              aria-pressed={filter === category}
              onClick={() => setFilter(category)}
            >
              {category}
            </button>
          ))}
        </fieldset>
      </div>
      <output className="sr-only">{visible.length} results</output>
      <div className="module-catalog grid overflow-hidden sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {visible.map(({ name, card }) => (
          <div key={name}>{card}</div>
        ))}
      </div>
    </>
  )
}
