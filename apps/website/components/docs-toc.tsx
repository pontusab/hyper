"use client"

import { useEffect, useMemo, useState } from "react"
import type { TocHeading } from "@/lib/docs"
import { useAudience } from "./audience-context"

export function DocsToc({ headings: all }: { readonly headings: readonly TocHeading[] }) {
  const { audience } = useAudience()
  const headings = useMemo(
    () => all.filter((h) => h.audience === undefined || h.audience === audience),
    [all, audience],
  )
  const [activeId, setActiveId] = useState<string>(headings[0]?.id ?? "")

  useEffect(() => {
    if (headings.length === 0) return
    const elements = headings
      .map((h) => document.getElementById(h.id))
      .filter((el): el is HTMLElement => el !== null)
    if (elements.length === 0) return

    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            setActiveId(entry.target.id)
            break
          }
        }
      },
      { rootMargin: "-80px 0px -70% 0px", threshold: 0 },
    )

    for (const el of elements) observer.observe(el)
    return () => observer.disconnect()
  }, [headings])

  if (headings.length === 0) return null

  return (
    <aside
      aria-label="On this page"
      className="sticky top-24 hidden max-h-[calc(100vh-7rem)] w-52 shrink-0 overflow-y-auto xl:block"
    >
      <div className="mb-3 font-mono text-[11px] font-medium tracking-[0.1em] text-zinc-500 uppercase">
        On this page
      </div>
      <ul className="space-y-1.5 border-l border-white/6">
        {headings.map((h) => {
          const active = activeId === h.id
          return (
            <li key={h.id}>
              <a
                href={`#${h.id}`}
                className={`block border-l -ml-px py-0.5 text-[12.5px] leading-snug transition-colors ${
                  h.level === 3 ? "pl-5" : "pl-3"
                } ${
                  active
                    ? "border-white text-white"
                    : "border-transparent text-zinc-500 hover:text-zinc-200"
                }`}
              >
                {h.text}
              </a>
            </li>
          )
        })}
      </ul>
    </aside>
  )
}
