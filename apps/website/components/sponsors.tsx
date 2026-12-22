import { ArrowUpRight, Heart } from "lucide-react"
import { SPONSOR_URL, SPONSORS } from "@/lib/sponsors"
import { MetallicButton } from "./metallic-button"

export function Sponsors() {
  return (
    <section id="sponsors" className="home-section">
      <div className="home-heading">
        <h2>Independent, open source.</h2>
        <p className="max-w-lg text-sm leading-relaxed text-zinc-400 sm:text-base">
          Hyper is MIT-licensed and not owned by a corporation. Sponsorship keeps development fast,
          focused, and sustainable.
        </p>
      </div>

      <div className="mx-auto grid max-w-3xl grid-cols-1 gap-px border border-white/6 bg-white/6 sm:grid-cols-3">
        {SPONSORS.map((sponsor) => (
          <a
            key={sponsor.login}
            href={sponsor.url}
            target="_blank"
            rel="noreferrer"
            className="group flex items-center gap-3.5 bg-black px-5 py-4 text-left transition-colors hover:bg-surface focus-visible:bg-surface"
          >
            {/* biome-ignore lint/performance/noImgElement: static GitHub avatar */}
            <img
              src={sponsor.avatarUrl}
              alt={sponsor.name}
              width={36}
              height={36}
              loading="lazy"
              decoding="async"
              className="size-9 shrink-0 border border-white/10 object-cover grayscale-[25%] transition duration-200 group-hover:grayscale-0"
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-medium text-zinc-100">
                {sponsor.name}
              </span>
              <span className="block truncate font-mono text-xs text-zinc-500">
                @{sponsor.login}
              </span>
            </span>
            <ArrowUpRight className="link-arrow size-3.5 shrink-0 text-zinc-600 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-visible:opacity-100" />
          </a>
        ))}

        <a
          href={SPONSOR_URL}
          target="_blank"
          rel="noreferrer"
          className="group flex items-center gap-3.5 bg-black px-5 py-4 text-left transition-colors hover:bg-surface focus-visible:bg-surface"
        >
          <span className="flex size-9 shrink-0 items-center justify-center border border-white/10 bg-white/[0.02] text-zinc-400 transition-colors group-hover:border-white/25 group-hover:text-white">
            <Heart className="size-3.5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium text-zinc-200 transition-colors group-hover:text-white">
              And you
            </span>
            <span className="block truncate font-mono text-xs text-zinc-500">Become a sponsor</span>
          </span>
          <ArrowUpRight className="link-arrow size-3.5 shrink-0 text-zinc-600 group-hover:text-white" />
        </a>
      </div>

      <div className="mt-8 flex justify-center">
        <MetallicButton
          href={SPONSOR_URL}
          variant="secondary"
          className="h-10 px-6 font-mono text-xs tracking-[0.04em]"
        >
          <span className="inline-flex items-center gap-2">
            <Heart className="size-3.5" />
            Sponsor on GitHub
          </span>
        </MetallicButton>
      </div>
    </section>
  )
}
