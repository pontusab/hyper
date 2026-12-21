import type { Metadata } from "next"
import { Footer } from "@/components/footer"
import { Letterhead } from "@/components/letterhead"
import { ModuleBrowser } from "@/components/module-browser"
import { ModuleCard, moduleInfo } from "@/components/module-grid"
import { loadManifests } from "@/lib/manifests"

export const metadata: Metadata = {
  title: "Registry",
  description: "Browse the Hyper registry for install commands and usage examples.",
  alternates: { canonical: "https://hyperjs.ai/registry" },
}

export const revalidate = 300

export default async function RegistryPage() {
  const { index } = await loadManifests()
  const items = index.components
    .map(moduleInfo)
    .sort((a, b) => a.label.localeCompare(b.label))
    .map((item) => ({
      name: item.name,
      category: item.category,
      card: <ModuleCard {...item} />,
    }))

  return (
    <main className="min-h-screen bg-black text-white">
      <Letterhead />
      <section className="wide-shell py-28 sm:py-36">
        <ModuleBrowser items={items} />
      </section>
      <Footer />
    </main>
  )
}
