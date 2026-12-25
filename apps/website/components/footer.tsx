import { ArrowUpRight } from "lucide-react"
import Link from "next/link"
import { BrandAssetsButton } from "./brand-assets"
import { CreateCommand } from "./create-command"
import { ThemeToggle } from "./theme-toggle"

const groups = [
  {
    title: "Framework",
    links: [
      ["Docs", "/docs"],
      ["Packages", "/docs/packages"],
      ["Comparison", "/docs/comparison"],
      ["Benchmarks", "/docs/benchmarks"],
      ["Examples", "/#examples"],
    ],
  },
  {
    title: "For agents",
    links: [
      ["Agent rules", "/docs/packages/agent-rules"],
      ["llms.txt", "/llms.txt"],
      ["llms-full.txt", "/llms-full.txt"],
      ["Registry MCP", "/mcp"],
    ],
  },
  {
    title: "Community",
    links: [
      ["GitHub", "https://github.com/pontusab/hyper"],
      ["Issues", "https://github.com/pontusab/hyper/issues"],
      ["X", "https://x.com/pontusab"],
      ["Sponsor", "https://github.com/sponsors/pontusab"],
    ],
  },
] as const

export function Footer() {
  return (
    <footer className="mt-6 border-t-[1px] border-white/5 bg-linear-to-b from-bg-deep to-black sm:mt-10">
      <div className="wide-shell grid gap-16 py-20 sm:py-28 lg:grid-cols-[2fr_3fr] lg:py-36">
        <div>
          <h2 className="font-display text-4xl leading-none font-medium tracking-[-0.045em] sm:text-5xl">
            Get started.
          </h2>
          <CreateCommand location="footer" className="mt-7 h-14 max-w-sm sm:text-sm" />
        </div>
        <nav
          aria-label="Footer"
          className="grid grid-cols-3 gap-2 text-[clamp(0.75rem,3.5vw,1rem)] sm:gap-8 lg:text-lg"
        >
          {groups.map(({ title, links }) => (
            <div key={title} className="flex flex-col items-start gap-4">
              <h2 className="mb-2 font-medium text-white">{title}</h2>
              {links.map(([label, href]) => (
                <Link
                  key={href}
                  href={href}
                  target={href.startsWith("https:") ? "_blank" : undefined}
                  rel={href.startsWith("https:") ? "noreferrer" : undefined}
                  className="group inline-flex items-center gap-1 text-zinc-400 transition-colors hover:text-white"
                >
                  {label}
                  {href.startsWith("https:") && (
                    <ArrowUpRight className="link-arrow size-3.5 text-zinc-600" />
                  )}
                </Link>
              ))}
              {title === "Community" && <BrandAssetsButton />}
            </div>
          ))}
        </nav>
      </div>
      <div className="wide-shell flex flex-wrap items-center justify-between gap-4 pb-10 text-left font-mono text-xs text-zinc-400 sm:pb-14 sm:text-sm">
        <span>© {new Date().getFullYear()} Hyper · MIT</span>
        <ThemeToggle />
      </div>
    </footer>
  )
}
