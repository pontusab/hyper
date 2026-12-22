import { ModuleBrowser } from "@/components/module-browser"
import { ModuleCard, PACKAGES_CATALOG } from "@/components/module-grid"
import { JsonLd } from "@/components/json-ld"
import { pageMetadata } from "@/lib/site"
import { docJsonLd } from "@/lib/structured-data"

export const dynamic = "force-static"

const DESCRIPTION =
  "Browse all official Hyper packages: auth, rate limiting, CORS, caching, OpenAPI, MCP, and more, with API docs and install commands."

export const metadata = pageMetadata({
  title: "Bun API Middleware and Packages",
  description: DESCRIPTION,
  path: "/docs/packages",
})

export default function PackagesPage() {
  const items = [...PACKAGES_CATALOG]
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((item) => ({
      name: item.name,
      category: item.category,
      card: <ModuleCard {...item} />,
    }))

  return (
    <div className="mx-auto w-full max-w-[74rem] px-6 py-10 sm:px-10 lg:py-12">
      <JsonLd
        data={docJsonLd({ title: "Packages", description: DESCRIPTION, path: "/docs/packages" })}
      />
      <header className="mb-8 max-w-2xl">
        <div className="mb-2.5 font-mono text-[11px] font-medium tracking-[0.1em] text-zinc-400 uppercase">
          Packages
        </div>
        <h1 className="font-display text-3xl font-medium tracking-[-0.035em] text-white sm:text-4xl">
          All packages.
        </h1>
        <p className="mt-3 text-[15px] leading-relaxed text-zinc-400">
          Every official Hyper package — click any card for installation, configuration, and
          complete API documentation.
        </p>
      </header>

      <ModuleBrowser items={items} />
    </div>
  )
}
