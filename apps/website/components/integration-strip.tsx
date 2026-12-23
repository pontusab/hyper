import Link from "next/link"
import { INTEGRATION_WORDMARKS } from "@/lib/integration-wordmarks"
import { OFFICIAL_INTEGRATIONS, type OfficialIntegration } from "@/lib/integrations"

function IntegrationLogoLink({
  item,
  duplicate = false,
}: {
  readonly item: OfficialIntegration
  readonly duplicate?: boolean
}) {
  const wordmark = INTEGRATION_WORDMARKS[item.slug]
  if (!wordmark) return null

  return (
    <Link
      href={`/docs/packages/${item.slug}`}
      title={`@hyper/${item.slug} — ${item.tagline}`}
      aria-label={duplicate ? undefined : `${item.name} integration`}
      tabIndex={duplicate ? -1 : undefined}
      className="group relative flex h-16 shrink-0 items-center px-8 text-zinc-500 transition-colors duration-200 hover:text-white focus-visible:text-white focus-visible:outline-none sm:px-11"
    >
      <svg
        viewBox={wordmark.viewBox}
        aria-hidden="true"
        fill="currentColor"
        style={{ height: wordmark.height }}
        className="w-auto transition-[color,filter] duration-200 group-hover:drop-shadow-[0_0_12px_rgba(79,143,255,0.35)]"
      >
        {wordmark.paths.map((p, idx) => (
          <path key={idx} d={p.d} fillRule={p.fillRule} />
        ))}
      </svg>
    </Link>
  )
}

export function IntegrationStrip() {
  return (
    <section
      aria-label="Official integrations"
      className="w-full border-b border-white/6 bg-black py-5 sm:py-6"
    >
      <div className="integration-marquee relative w-full overflow-hidden">
        <div className="integration-marquee-track flex w-max items-center">
          <div className="flex shrink-0 items-center">
            {OFFICIAL_INTEGRATIONS.map((item) => (
              <IntegrationLogoLink key={item.slug} item={item} />
            ))}
          </div>
          <div aria-hidden="true" className="flex shrink-0 items-center">
            {OFFICIAL_INTEGRATIONS.map((item) => (
              <IntegrationLogoLink key={`${item.slug}-dup`} item={item} duplicate />
            ))}
          </div>
        </div>
      </div>
    </section>
  )
}
