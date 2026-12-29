"use client"

import { ChevronRight, Menu, X } from "lucide-react"
import Link from "next/link"
import { usePathname } from "next/navigation"
import { useEffect, useRef, useState } from "react"
import type { DocNavGroup } from "@/lib/docs"
import { HOSTING_ICONS, type HostingIconId } from "@/lib/hosting-icons"
import { PACKAGE_ICON_PATHS } from "@/lib/package-icons"

function HostingSvgIcon({
  name,
  active,
}: {
  readonly name: HostingIconId
  readonly active: boolean
}) {
  const icon = HOSTING_ICONS[name]
  return (
    <svg
      viewBox={icon.viewBox}
      aria-hidden="true"
      className={`docs-hosting-icon h-3.5 w-3.5 shrink-0 ${
        icon.monochrome ? "docs-hosting-icon-mono" : ""
      } ${active ? "docs-hosting-icon-active" : ""}`}
      fill={icon.monochrome ? "currentColor" : "none"}
    >
      {icon.paths.map((p, i) => (
        <path key={i} d={p.d} fill={p.fill ?? "currentColor"} />
      ))}
    </svg>
  )
}

function PackageSvgIcon({ name, active }: { readonly name: string; readonly active: boolean }) {
  const d = PACKAGE_ICON_PATHS[name] ?? PACKAGE_ICON_PATHS.core!
  return (
    <svg
      viewBox="0 0 28 28"
      aria-hidden="true"
      className={`docs-nav-icon h-3.5 w-3.5 shrink-0 ${active ? "docs-nav-icon-active" : ""}`}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="square"
    >
      <g transform="matrix(1 0 -0.14 1 2 0)">
        <path d={d} />
        <path className="docs-nav-icon-pulse" d={d} pathLength="100" />
      </g>
    </svg>
  )
}

function SidebarGroup({
  group,
  pathname,
  onNavigate,
}: {
  readonly group: DocNavGroup
  readonly pathname: string
  readonly onNavigate?: () => void
}) {
  const hasActiveChild =
    (group.overviewHref ? pathname === group.overviewHref : false) ||
    group.items.some((item) => item.href === pathname)
  const [expanded, setExpanded] = useState(
    group.collapsible ? !group.defaultCollapsed || hasActiveChild : true,
  )

  useEffect(() => {
    if (group.collapsible && hasActiveChild) {
      setExpanded(true)
    }
  }, [group.collapsible, hasActiveChild])

  if (group.collapsible) {
    return (
      <div className="border-t border-white/6 pt-4">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className={`docs-group-toggle group flex w-full items-center justify-between px-3 py-1.5 font-mono text-[11px] font-medium tracking-[0.1em] uppercase transition-colors ${
            hasActiveChild || expanded ? "text-zinc-200" : "text-zinc-500 hover:text-zinc-200"
          }`}
        >
          <span>{group.title}</span>
          <span className="inline-flex items-center gap-1.5">
            <span className="border border-white/10 bg-white/[0.03] px-1.5 py-0.5 text-[10px] leading-none tracking-normal text-zinc-400">
              {group.items.length}
            </span>
            <ChevronRight
              className={`h-3.5 w-3.5 text-zinc-500 transition-transform duration-200 ${
                expanded ? "rotate-90 text-white" : "group-hover:text-zinc-300"
              }`}
            />
          </span>
        </button>

        {expanded ? (
          <ul className="mt-1.5 space-y-0.5">
            {group.overviewHref ? (
              <li>
                <Link
                  href={group.overviewHref}
                  onClick={onNavigate}
                  aria-current={pathname === group.overviewHref ? "page" : undefined}
                  className={`docs-nav-link group relative flex items-center overflow-hidden px-3 py-1.5 text-[13px] transition-colors ${
                    pathname === group.overviewHref
                      ? "docs-nav-link-active font-medium text-white"
                      : "text-zinc-400 hover:text-white"
                  }`}
                >
                  {pathname === group.overviewHref ? (
                    <span aria-hidden="true" className="docs-electric-rail" />
                  ) : null}
                  <span className="truncate">{group.overviewLabel ?? "Overview"}</span>
                </Link>
              </li>
            ) : null}
            {group.items.map((item) => {
              const active = pathname === item.href
              return (
                <li key={item.href}>
                  <Link
                    href={item.href}
                    onClick={onNavigate}
                    aria-current={active ? "page" : undefined}
                    title={item.packageId}
                    className={`docs-nav-link group relative flex items-center gap-2.5 overflow-hidden px-3 py-1.5 text-[13.5px] transition-colors ${
                      active ? "docs-nav-link-active text-white" : "text-zinc-400 hover:text-white"
                    }`}
                  >
                    {active ? <span aria-hidden="true" className="docs-electric-rail" /> : null}
                    {item.icon ? <PackageSvgIcon name={item.icon} active={active} /> : null}
                    <span className="truncate">{item.title}</span>
                  </Link>
                </li>
              )
            })}
          </ul>
        ) : null}
      </div>
    )
  }

  return (
    <div>
      <div className="mb-2 px-3 font-mono text-[11px] font-medium tracking-[0.1em] text-zinc-500 uppercase">
        {group.title}
      </div>
      <ul className="space-y-0.5">
        {group.items.map((item) => {
          const active = pathname === item.href
          return (
            <li key={item.href}>
              <Link
                href={item.href}
                onClick={onNavigate}
                aria-current={active ? "page" : undefined}
                className={`docs-nav-link group relative flex items-center ${
                  item.hostingIcon || item.icon ? "gap-2.5" : ""
                } overflow-hidden px-3 py-1.5 text-[13.5px] transition-colors ${
                  active
                    ? "docs-nav-link-active font-medium text-white"
                    : "text-zinc-400 hover:text-zinc-100"
                }`}
              >
                {active ? <span aria-hidden="true" className="docs-electric-rail" /> : null}
                {item.hostingIcon ? (
                  <HostingSvgIcon name={item.hostingIcon} active={active} />
                ) : item.icon ? (
                  <PackageSvgIcon name={item.icon} active={active} />
                ) : null}
                <span className="truncate">{item.title}</span>
              </Link>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function NavGroups({
  groups,
  pathname,
  onNavigate,
}: {
  readonly groups: readonly DocNavGroup[]
  readonly pathname: string
  readonly onNavigate?: () => void
}) {
  return (
    <div className="space-y-6">
      <nav aria-label="Documentation" className="space-y-6">
        {groups.map((group) => (
          <SidebarGroup
            key={group.title}
            group={group}
            pathname={pathname}
            onNavigate={onNavigate}
          />
        ))}
      </nav>
      <div className="border-t border-white/6 pt-4">
        <div className="mb-2 px-3 font-mono text-[10px] tracking-[0.1em] text-zinc-500 uppercase">
          Agent resources
        </div>
        <div className="flex flex-wrap gap-1.5 px-3 font-mono text-[11px]">
          <a
            href="/llms.txt"
            target="_blank"
            rel="noreferrer"
            className="border border-white/8 bg-bg-deep px-2 py-0.5 text-zinc-400 transition-colors hover:border-white/25 hover:text-white"
          >
            llms.txt
          </a>
          <a
            href="/llms-full.txt"
            target="_blank"
            rel="noreferrer"
            className="border border-white/8 bg-bg-deep px-2 py-0.5 text-zinc-400 transition-colors hover:border-white/25 hover:text-white"
          >
            llms-full.txt
          </a>
          <a
            href="/mcp"
            target="_blank"
            rel="noreferrer"
            className="border border-white/8 bg-bg-deep px-2 py-0.5 text-zinc-400 transition-colors hover:border-white/25 hover:text-white"
          >
            /mcp
          </a>
        </div>
      </div>
    </div>
  )
}

export function DocsSidebar({ groups }: { readonly groups: readonly DocNavGroup[] }) {
  const pathname = usePathname()
  const [open, setOpen] = useState(false)
  const asideRef = useRef<HTMLElement>(null)

  useEffect(() => {
    setOpen(false)
    const active = asideRef.current?.querySelector<HTMLElement>('[aria-current="page"]')
    active?.scrollIntoView({ block: "nearest" })
  }, [pathname])

  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false)
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [open])

  const activeItem =
    groups.flatMap((g) => g.items).find((item) => item.href === pathname) ??
    groups
      .filter((g) => g.overviewHref === pathname)
      .map((g) => ({ title: g.overviewLabel ?? g.title }))[0]

  return (
    <>
      {/* Mobile sticky docs bar */}
      <div className="sticky top-16 z-30 flex items-center justify-between border-b border-white/6 bg-black/92 px-5 py-3 backdrop-blur-md lg:hidden">
        <button
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Open documentation navigation"
          aria-expanded={open}
          className="inline-flex items-center gap-2 font-mono text-xs text-zinc-200 transition-colors hover:text-white"
        >
          <Menu className="h-4 w-4 text-zinc-400" />
          <span>Docs</span>
          {activeItem ? <span className="text-zinc-600">/</span> : null}
          {activeItem ? <span className="text-zinc-400">{activeItem.title}</span> : null}
        </button>
      </div>

      {/* Mobile slide-over drawer */}
      {open ? (
        <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true">
          <button
            type="button"
            aria-label="Close navigation"
            onClick={() => setOpen(false)}
            className="fixed inset-0 bg-black/75 backdrop-blur-xs"
          />
          <div className="fixed inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col border-r border-white/10 bg-black">
            <div className="flex h-16 items-center justify-between border-b border-white/6 px-5">
              <span className="font-mono text-xs font-medium tracking-[0.14em] text-white uppercase">
                Documentation
              </span>
              <button
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close navigation"
                className="p-1 text-zinc-400 transition-colors hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <div className="flex-1 overflow-y-auto px-4 py-6">
              <NavGroups groups={groups} pathname={pathname} onNavigate={() => setOpen(false)} />
            </div>
          </div>
        </div>
      ) : null}

      {/* Desktop flush-left fixed sidebar */}
      <aside
        ref={asideRef}
        className="docs-sidebar-scroll fixed top-16 bottom-0 left-0 hidden w-64 overflow-y-auto border-r border-white/6 bg-black px-5 py-7 lg:block"
      >
        <NavGroups groups={groups} pathname={pathname} />
      </aside>
    </>
  )
}
