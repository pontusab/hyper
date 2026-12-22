import { Benchmark } from "@/components/benchmark"
import { StarterExamples } from "@/components/feature-sections"
import { Footer } from "@/components/footer"
import { Hero } from "@/components/hero"
import { Letterhead } from "@/components/letterhead"
import { ModuleGrid } from "@/components/module-grid"
import { Sponsors } from "@/components/sponsors"

export const dynamic = "force-static"

export default function HomePage() {
  return (
    <main className="min-h-screen bg-black text-white">
      <Letterhead />
      <Hero />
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
