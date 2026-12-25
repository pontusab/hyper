export const SPONSOR_URL = "https://github.com/sponsors/pontusab"

/**
 * Sponsor tiers (prices are managed on GitHub Sponsors):
 * - `platinum`: $500+/mo — top featured wordmark row + docs banner
 * - `gold`: $250+/mo — featured wordmark row + docs banner
 * - `silver`: $100+/mo — wordmark row
 * - `one-time`: non-recurring contributions — wordmark row only
 * - `backer`: $5+/mo — individual supporter grid
 */
export type SponsorTier = "platinum" | "gold" | "silver" | "one-time" | "backer"

export interface LogoSponsor {
  readonly slug: string
  readonly name: string
  readonly tier: Exclude<SponsorTier, "backer">
  readonly url: string
  readonly tagline?: string
  /** Optional fallback image URL when no inline SVG exists in `SPONSOR_WORDMARKS`. */
  readonly logoUrl?: string
}

export interface IndividualSponsor {
  readonly login: string
  readonly name: string
  readonly tier: "backer"
  readonly url: string
  readonly avatarUrl: string
}

export const LOGO_SPONSORS: readonly LogoSponsor[] = [
  {
    slug: "trycomp",
    name: "Comp AI",
    tier: "platinum",
    url: "https://trycomp.ai?ref=hyper",
    tagline: "AI compliance automation for SOC 2, ISO 27001 & HIPAA",
  },
  {
    slug: "context-dev",
    name: "Context.dev",
    tier: "silver",
    url: "https://www.context.dev?ref=hyper",
    tagline: "Search & scrape infrastructure for AI products and agents",
  },
  {
    slug: "neon",
    name: "Neon",
    tier: "one-time",
    url: "https://neon.com?ref=hyper",
    tagline: "Serverless Postgres with database branching",
  },
]

export const BACKER_SPONSORS: readonly IndividualSponsor[] = [
  {
    login: "numman-ali",
    name: "Numman Ali",
    tier: "backer",
    url: "https://github.com/numman-ali",
    avatarUrl:
      "https://avatars.githubusercontent.com/u/35879093?u=b07f815474dbe37098cd17749bce061857e6a717&v=4",
  },
  {
    login: "powerofsoul",
    name: "Munteanu Florin",
    tier: "backer",
    url: "https://github.com/powerofsoul",
    avatarUrl:
      "https://avatars.githubusercontent.com/u/11059508?u=d41b0897ab9f685f04573f19d240bdaf6b03f4ba&v=4",
  },
]

export const PLATINUM_SPONSORS = LOGO_SPONSORS.filter((sponsor) => sponsor.tier === "platinum")
export const GOLD_SPONSORS = LOGO_SPONSORS.filter((sponsor) => sponsor.tier === "gold")
export const SILVER_SPONSORS = LOGO_SPONSORS.filter((sponsor) => sponsor.tier === "silver")
export const ONE_TIME_SPONSORS = LOGO_SPONSORS.filter((sponsor) => sponsor.tier === "one-time")
export const FEATURED_SPONSORS: readonly LogoSponsor[] = [...PLATINUM_SPONSORS, ...GOLD_SPONSORS]
