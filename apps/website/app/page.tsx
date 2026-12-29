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
import { Testimonials } from "@/components/testimonials"
import { DESCRIPTION, HOME_TITLE, OG_HERO_VIDEO, OG_IMAGE, SITE_NAME, SITE_URL } from "@/lib/site"
import { homeJsonLd } from "@/lib/structured-data"

export const dynamic = "force-static"

export const metadata: Metadata = {
  alternates: { canonical: SITE_URL },
  openGraph: {
    title: HOME_TITLE,
    description: DESCRIPTION,
    type: "website",
    url: SITE_URL,
    siteName: SITE_NAME,
    images: [OG_IMAGE],
    videos: [OG_HERO_VIDEO],
  },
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
        <Testimonials />
        <Sponsors />
      </div>
      <Footer />
    </main>
  )
}
