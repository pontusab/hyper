import { ArrowUpRight } from "lucide-react"
import Link from "next/link"
import { CreateCommand } from "./create-command"

const groups = [
  {
    title: "Framework",
    links: [
      ["Benchmarks", "/#benchmarks"],
      ["Examples", "/#examples"],
      ["Registry", "/registry"],
    ],
  },
  {
    title: "For agents",
    links: [
      ["Agent rules", "/c/agent-rules"],
      ["MCP server", "/c/mcp"],
      ["Registry MCP", "/mcp"],
    ],
  },
  {
    title: "Community",
    links: [
      ["GitHub", "https://github.com/pontusab/hyper"],
      ["Issues", "https://github.com/pontusab/hyper/issues"],
      ["X", "https://x.com/pontusab"],
    ],
  },
] as const

function FooterMark() {
  return (
    <svg viewBox="0 0 1016 200" aria-hidden="true" className="block w-full">
      <defs>
        <linearGradient id="footer-ink" x2="0" y2="1">
          <stop stopColor="#a1a1a6" />
          <stop offset="0.24" stopColor="#fafafa" />
          <stop offset="0.4" stopColor="#e4e4e7" />
          <stop offset="0.72" stopColor="#58585d" />
          <stop offset="1" stopColor="#101012" />
        </linearGradient>
        <linearGradient id="footer-shine" x2="1" y2="0">
          <stop stopColor="white" stopOpacity="0" />
          <stop offset="0.5" stopColor="white" stopOpacity="0.55" />
          <stop offset="1" stopColor="white" stopOpacity="0" />
        </linearGradient>
        <pattern id="footer-grain" width="3" height="3" patternUnits="userSpaceOnUse">
          <circle cx="1.5" cy="1.5" r="0.65" fill="black" opacity="0.35" />
        </pattern>
        <path
          id="footer-letters"
          fillRule="evenodd"
          d="M0 0H56V74H126V0H182V200H126V123H56V200H0Z
             M190 0H254L296 78L338 0H401L324 127V200H268V127Z
             M409 0H504Q589 0 589 74Q589 148 504 148H465V200H409Z
             M465 45V103H501Q532 103 532 74Q532 45 501 45Z
             M602 0H762V45H658V77H753V121H658V155H763V200H602Z
             M780 0H878Q964 0 964 71Q964 115 924 133L976 200H909L867 143H836V200H780Z
             M836 45V99H876Q907 99 907 72Q907 45 876 45Z"
        />
        <clipPath id="footer-clip">
          <use href="#footer-letters" />
        </clipPath>
      </defs>
      <g transform="matrix(1 0 -0.2 1 40 0)">
        <use href="#footer-letters" fill="url(#footer-ink)" />
        <g clipPath="url(#footer-clip)">
          <rect
            width="280"
            height="200"
            fill="url(#footer-shine)"
            className="hidden -translate-x-full group-hover:translate-x-full group-focus-visible:translate-x-full motion-safe:block motion-safe:group-hover:transition-transform motion-safe:group-hover:duration-1000 motion-safe:group-focus-visible:transition-transform motion-safe:group-focus-visible:duration-1000"
          />
        </g>
        <use href="#footer-letters" fill="url(#footer-grain)" />
      </g>
    </svg>
  )
}

export function Footer() {
  return (
    <footer className="mt-6 border-t-[1px] border-white/5 bg-linear-to-b from-bg-deep to-black sm:mt-10">
      <div className="wide-shell grid gap-y-10 pt-16 pb-14 sm:pt-24 sm:pb-20 md:grid-cols-[2fr_3fr] xl:grid-cols-[1fr_3fr]">
        <div className="md:pr-7">
          <Link href="/" className="font-mono text-sm font-semibold tracking-[0.22em] text-white">
            HYPER
          </Link>
          <CreateCommand className="mt-4 md:max-w-72" />
        </div>
        <nav aria-label="Footer" className="grid grid-cols-3 gap-2 text-xs sm:gap-0 sm:text-sm">
          {groups.map(({ title, links }) => (
            <div key={title} className="flex flex-col items-start gap-2.5">
              <h2 className="mb-1.5 font-medium leading-6 text-white">{title}</h2>
              {links.map(([label, href]) => (
                <Link
                  key={href}
                  href={href}
                  className="group inline-flex items-center gap-1 text-zinc-400 transition-colors hover:text-white"
                >
                  {label}
                  {href.startsWith("https:") && (
                    <ArrowUpRight className="link-arrow size-3 text-zinc-600" />
                  )}
                </Link>
              ))}
            </div>
          ))}
        </nav>
      </div>
      <Link href="/" aria-label="Hyper home" className="wide-shell group block">
        <FooterMark />
      </Link>
      <div className="wide-shell py-6 text-left font-mono text-[11px] text-zinc-400 sm:py-8">
        © {new Date().getFullYear()} Hyper · MIT
      </div>
    </footer>
  )
}
