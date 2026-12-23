import type { Metadata } from "next"
import { Benchmark } from "@/components/benchmark"
import { StarterExamples } from "@/components/feature-sections"
import { Footer } from "@/components/footer"
import { Hero } from "@/components/hero"
import { IntegrationStrip } from "@/components/integration-strip"
import { JsonLd } from "@/components/json-ld"
import { Letterhead } from "@/components/letterhead"
import { ModuleGrid } from "@/components/module-grid"
import { Sponsors } from "@/components/sponsors"
import { SITE_URL } from "@/lib/site"
import { homeJsonLd } from "@/lib/structured-data"

export const dynamic = "force-static"

export const metadata: Metadata = {
  alternates: { canonical: SITE_URL },
}

export default function HomePage() {
  return (
    <main className="min-h-screen bg-black text-white">
      <JsonLd data={homeJsonLd()} />
      <Letterhead />
      <Hero />
      <IntegrationStrip />
      <div className="home-sections">
        <Benchmark />
        <StarterExamples />
        <ModuleGrid />
        <Sponsors />
      </div>
      <Footer />
    </main>
  )
}
