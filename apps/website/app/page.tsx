import { Benchmark } from "@/components/benchmark"
import { StarterExamples } from "@/components/feature-sections"
import { Footer } from "@/components/footer"
import { Hero } from "@/components/hero"
import { Letterhead } from "@/components/letterhead"
import { ModuleGrid } from "@/components/module-grid"
import { TEMPLATES } from "../../../packages/cli/src/templates"

export default function HomePage() {
  const starter = TEMPLATES.minimal?.files["src/app.ts"]
  if (!starter) throw new Error("Missing src/app.ts in the minimal Hyper template")

  return (
    <main className="min-h-screen bg-black text-white">
      <Letterhead />
      <Hero />
      <div className="home-sections">
        <Benchmark />
        <StarterExamples starter={starter.trimEnd()} />
        <ModuleGrid />
      </div>
      <Footer />
    </main>
  )
}
