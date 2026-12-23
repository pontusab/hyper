import { ArrowUpRight, Heart } from "lucide-react"
import { SPONSOR_WORDMARKS } from "@/lib/sponsor-wordmarks"
import {
  BACKER_SPONSORS,
  GOLD_SPONSORS,
  PLATINUM_SPONSORS,
  SILVER_SPONSORS,
  SPONSOR_URL,
  type LogoSponsor,
} from "@/lib/sponsors"
import { MetallicButton } from "./metallic-button"

function TierDivider({ label }: { readonly label: string }) {
  return (
    <div className="mb-4 flex items-center gap-4">
      <span aria-hidden="true" className="h-px flex-1 bg-white/6" />
      <span className="font-mono text-[11px] tracking-[0.16em] text-zinc-500 uppercase">
        {label}
      </span>
      <span aria-hidden="true" className="h-px flex-1 bg-white/6" />
    </div>
  )
}

function SponsorLogoTile({
  sponsor,
  scale = 1,
  featured = false,
}: {
  readonly sponsor: LogoSponsor
  readonly scale?: number
  readonly featured?: boolean
}) {
  const wordmark = SPONSOR_WORDMARKS[sponsor.slug]
  const padding =
    sponsor.tier === "platinum"
      ? "min-h-40 py-12 px-10"
      : sponsor.tier === "gold"
        ? "min-h-36 py-11 px-10"
        : featured
          ? "min-h-32 py-10 px-8"
          : "min-h-28 py-8 px-7"

  return (
    <a
      href={sponsor.url}
      target="_blank"
      rel="noreferrer"
      title={sponsor.tagline ? `${sponsor.name} — ${sponsor.tagline}` : sponsor.name}
      aria-label={sponsor.tagline ? `${sponsor.name} — ${sponsor.tagline}` : sponsor.name}
      className={`group relative flex ${padding} flex-col items-center justify-center gap-3.5 overflow-hidden bg-black text-center text-zinc-200 transition-colors duration-200 hover:bg-surface hover:text-white focus-visible:bg-surface focus-visible:text-white focus-visible:outline-none`}
    >
      <span
        aria-hidden="true"
        className="pointer-events-none absolute inset-x-0 top-0 h-px bg-linear-to-r from-transparent via-white/15 to-transparent opacity-0 transition-opacity duration-300 group-hover:opacity-100"
      />

      {wordmark ? (
        <svg
          viewBox={wordmark.viewBox}
          aria-hidden="true"
          fill="currentColor"
          style={{ height: Math.round(wordmark.height * scale) }}
          className="w-auto transition-[color,filter] duration-200 group-hover:drop-shadow-[0_0_16px_rgba(79,143,255,0.3)]"
        >
          {wordmark.paths.map((path, idx) => (
            <path key={idx} d={path.d} fillRule={path.fillRule} />
          ))}
        </svg>
      ) : sponsor.logoUrl ? (
        <img
          src={sponsor.logoUrl}
          alt={sponsor.name}
          loading="lazy"
          decoding="async"
          className="max-h-8 w-auto object-contain opacity-85 transition-opacity duration-200 group-hover:opacity-100"
        />
      ) : (
        <span className="font-display text-xl font-medium tracking-[-0.025em]">{sponsor.name}</span>
      )}

      {sponsor.tagline ? (
        <span className="max-w-md text-xs leading-relaxed text-zinc-500 transition-colors duration-200 group-hover:text-zinc-400">
          {sponsor.tagline}
        </span>
      ) : null}

      <ArrowUpRight className="link-arrow absolute top-4 right-4 size-3.5 text-zinc-600 transition-opacity duration-200 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-visible:opacity-100" />
    </a>
  )
}

function gridColsFor(count: number, maxCols: 2 | 3): string {
  if (count <= 1) return "grid-cols-1"
  if (count === 2 || maxCols === 2) return "grid-cols-1 sm:grid-cols-2"
  return "grid-cols-1 sm:grid-cols-3"
}

export function Sponsors() {
  return (
    <section id="sponsors" className="home-section">
      <div className="home-heading">
        <h2>Backed by our sponsors.</h2>
        <p className="max-w-lg text-sm leading-relaxed text-zinc-400 sm:text-base">
          Hyper is MIT-licensed and made possible by the people and companies supporting it.
        </p>
      </div>

      <div className="mx-auto max-w-3xl space-y-10">
        {PLATINUM_SPONSORS.length > 0 ? (
          <div>
            <TierDivider label="Platinum Sponsors" />
            <div
              className={`grid ${gridColsFor(PLATINUM_SPONSORS.length, 2)} gap-px border border-white/6 bg-white/6`}
            >
              {PLATINUM_SPONSORS.map((sponsor) => (
                <SponsorLogoTile
                  key={sponsor.slug}
                  sponsor={sponsor}
                  scale={1.45}
                  featured={PLATINUM_SPONSORS.length === 1}
                />
              ))}
            </div>
          </div>
        ) : null}

        {GOLD_SPONSORS.length > 0 ? (
          <div>
            <TierDivider label="Gold Sponsors" />
            <div
              className={`grid ${gridColsFor(GOLD_SPONSORS.length, 2)} gap-px border border-white/6 bg-white/6`}
            >
              {GOLD_SPONSORS.map((sponsor) => (
                <SponsorLogoTile
                  key={sponsor.slug}
                  sponsor={sponsor}
                  scale={1.3}
                  featured={GOLD_SPONSORS.length === 1}
                />
              ))}
            </div>
          </div>
        ) : null}

        {SILVER_SPONSORS.length > 0 ? (
          <div>
            <TierDivider label="Silver Sponsors" />
            <div
              className={`grid ${gridColsFor(SILVER_SPONSORS.length, 3)} gap-px border border-white/6 bg-white/6`}
            >
              {SILVER_SPONSORS.map((sponsor) => (
                <SponsorLogoTile
                  key={sponsor.slug}
                  sponsor={sponsor}
                  scale={SILVER_SPONSORS.length === 1 ? 1.15 : 1}
                  featured={SILVER_SPONSORS.length === 1}
                />
              ))}
            </div>
          </div>
        ) : null}

        {BACKER_SPONSORS.length > 0 ? (
          <div>
            <TierDivider label="Backers" />
            <div
              className={`grid ${gridColsFor(BACKER_SPONSORS.length, 3)} gap-px border border-white/6 bg-white/6`}
            >
              {BACKER_SPONSORS.map((sponsor) => (
                <a
                  key={sponsor.login}
                  href={sponsor.url}
                  target="_blank"
                  rel="noreferrer"
                  className="group flex items-center gap-3.5 bg-black px-5 py-4 text-left transition-colors hover:bg-surface focus-visible:bg-surface focus-visible:outline-none"
                >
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
            </div>
          </div>
        ) : null}
      </div>

      <div className="mt-10 flex justify-center">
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
