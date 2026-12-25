import { ArrowUpRight, Heart, Plus } from "lucide-react"
import { SPONSOR_WORDMARKS } from "@/lib/sponsor-wordmarks"
import {
  BACKER_SPONSORS,
  GOLD_SPONSORS,
  ONE_TIME_SPONSORS,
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
}: {
  readonly sponsor: LogoSponsor
  readonly scale?: number
}) {
  const wordmark = SPONSOR_WORDMARKS[sponsor.slug]
  const compact = sponsor.tier === "silver" || sponsor.tier === "one-time"
  const padding =
    sponsor.tier === "platinum"
      ? "min-h-40 gap-3.5 py-12 px-10"
      : sponsor.tier === "gold"
        ? "min-h-32 gap-3 py-9 px-8"
        : "min-h-28 gap-2.5 py-7 px-5"

  return (
    <a
      href={sponsor.url}
      target="_blank"
      rel="noreferrer"
      title={sponsor.tagline ? `${sponsor.name} — ${sponsor.tagline}` : sponsor.name}
      aria-label={sponsor.tagline ? `${sponsor.name} — ${sponsor.tagline}` : sponsor.name}
      className={`group relative flex ${padding} flex-col items-center justify-center overflow-hidden bg-black text-center text-zinc-200 transition-colors duration-200 hover:bg-surface hover:text-white focus-visible:bg-surface focus-visible:text-white focus-visible:outline-none`}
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
          className="max-w-full w-auto transition-[color,filter] duration-200 group-hover:drop-shadow-[0_0_16px_rgba(79,143,255,0.3)]"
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
          className={`${compact ? "max-h-5" : "max-h-8"} w-auto object-contain opacity-85 transition-opacity duration-200 group-hover:opacity-100`}
        />
      ) : (
        <span
          className={`font-display font-medium tracking-[-0.025em] ${compact ? "text-base" : "text-xl"}`}
        >
          {sponsor.name}
        </span>
      )}

      {!compact && sponsor.tagline ? (
        <span className="max-w-md text-xs leading-relaxed text-zinc-500 transition-colors duration-200 group-hover:text-zinc-400">
          {sponsor.tagline}
        </span>
      ) : null}

      <ArrowUpRight className="link-arrow absolute top-3.5 right-3.5 size-3.5 text-zinc-600 transition-opacity duration-200 sm:opacity-0 sm:group-hover:opacity-100 sm:group-focus-visible:opacity-100" />
    </a>
  )
}

function SponsorOpenSlot({
  tier,
  hideOnMobile = false,
}: {
  readonly tier: "gold" | "silver"
  readonly hideOnMobile?: boolean
}) {
  const padding = tier === "gold" ? "min-h-32 py-9 px-8" : "min-h-28 py-7 px-5"
  const label = tier === "gold" ? "Gold slot" : "Your logo"

  return (
    <a
      href={SPONSOR_URL}
      target="_blank"
      rel="noreferrer"
      aria-label={`Become a ${tier} sponsor`}
      className={`group relative ${hideOnMobile ? "hidden sm:flex" : "flex"} ${padding} flex-col items-center justify-center gap-2 bg-black text-center text-zinc-600 transition-colors duration-200 hover:bg-surface hover:text-zinc-300 focus-visible:bg-surface focus-visible:text-zinc-300 focus-visible:outline-none`}
    >
      <Plus
        aria-hidden="true"
        className="size-3.5 text-zinc-700 transition-colors duration-200 group-hover:text-zinc-400"
      />
      <span className="font-mono text-[11px] tracking-[0.12em] uppercase">{label}</span>
    </a>
  )
}

function openSlotCount(count: number, cols: 2 | 3): number {
  return (cols - (count % cols)) % cols
}

function gridColsFor(count: number, maxCols: 2 | 3): string {
  if (count <= 1) return "grid-cols-1"
  if (count === 2 || maxCols === 2) return "grid-cols-1 sm:grid-cols-2"
  return "grid-cols-1 sm:grid-cols-3"
}

export function Sponsors() {
  const goldOpenSlots = openSlotCount(GOLD_SPONSORS.length, 2)
  const silverOpenSlots = openSlotCount(SILVER_SPONSORS.length, 3)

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
                <SponsorLogoTile key={sponsor.slug} sponsor={sponsor} scale={1.45} />
              ))}
            </div>
          </div>
        ) : null}

        {GOLD_SPONSORS.length > 0 ? (
          <div>
            <TierDivider label="Gold Sponsors" />
            <div className="grid grid-cols-1 gap-px border border-white/6 bg-white/6 sm:grid-cols-2">
              {GOLD_SPONSORS.map((sponsor) => (
                <SponsorLogoTile key={sponsor.slug} sponsor={sponsor} scale={1.15} />
              ))}
              {Array.from({ length: goldOpenSlots }, (_, idx) => (
                <SponsorOpenSlot key={`gold-slot-${idx}`} tier="gold" hideOnMobile={idx > 0} />
              ))}
            </div>
          </div>
        ) : null}

        {SILVER_SPONSORS.length > 0 ? (
          <div>
            <TierDivider label="Silver Sponsors" />
            <div className="grid grid-cols-1 gap-px border border-white/6 bg-white/6 sm:grid-cols-3">
              {SILVER_SPONSORS.map((sponsor) => (
                <SponsorLogoTile key={sponsor.slug} sponsor={sponsor} scale={0.82} />
              ))}
              {Array.from({ length: silverOpenSlots }, (_, idx) => (
                <SponsorOpenSlot key={`silver-slot-${idx}`} tier="silver" hideOnMobile={idx > 0} />
              ))}
            </div>
          </div>
        ) : null}

        {ONE_TIME_SPONSORS.length > 0 ? (
          <div>
            <TierDivider label="One-time sponsors" />
            <div
              className={`grid ${gridColsFor(ONE_TIME_SPONSORS.length, 3)} gap-px border border-white/6 bg-white/6`}
            >
              {ONE_TIME_SPONSORS.map((sponsor) => (
                <SponsorLogoTile key={sponsor.slug} sponsor={sponsor} scale={0.82} />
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
