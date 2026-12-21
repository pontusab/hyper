import { ArrowUpRight } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { Footer } from "@/components/footer"
import { Letterhead } from "@/components/letterhead"
import { loadManifests } from "@/lib/manifests"

export const metadata: Metadata = {
  title: "Registry",
  description: "Every component in the Hyper registry. Install with the CLI, own the source.",
  alternates: { canonical: "https://hyperjs.ai/registry" },
}

export const revalidate = 300

export default async function RegistryPage() {
  const { index } = await loadManifests()
  const rows = [...index.components].sort((a, b) => a.name.localeCompare(b.name))

  return (
    <main className="min-h-screen bg-black text-white">
      <Letterhead />

      <section className="border-b border-white/[0.04] pt-28 pb-16 sm:pt-32 sm:pb-20">
        <div className="mx-auto max-w-5xl px-6">
          <p className="font-mono text-[11px] uppercase tracking-[0.2em] text-zinc-500">Registry</p>
          <h1 className="mt-2 text-3xl font-medium tracking-[-0.03em] text-white sm:text-4xl">
            {index.components.length} components, distributed as source.
          </h1>
          <p className="mt-3 max-w-2xl text-sm leading-relaxed text-zinc-400">
            Install with <span className="ic">bunx hyper add &lt;name&gt;</span> — the CLI copies
            plain TypeScript into <span className="ic">src/hyper/</span>, tracks each file in{" "}
            <span className="ic">hyper.lock.json</span>, and updates your{" "}
            <span className="ic">tsconfig.json</span> aliases. For AI agents, connect to{" "}
            <Link
              href="/mcp"
              className="text-zinc-200 underline decoration-white/25 underline-offset-4 hover:text-white"
            >
              https://hyperjs.ai/mcp
            </Link>
            .
          </p>
        </div>
      </section>

      <section className="border-b border-white/[0.04] py-14">
        <div className="mx-auto max-w-5xl px-6">
          <div className="overflow-hidden border border-white/[0.04] bg-[#060606]">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr className="border-b border-white/[0.04] text-left font-mono text-[11px] uppercase tracking-wider text-zinc-500">
                  <th className="px-4 py-3 font-medium">Component</th>
                  <th className="hidden px-4 py-3 font-medium sm:table-cell">Version</th>
                  <th className="hidden px-4 py-3 font-medium md:table-cell">Files</th>
                  <th className="px-4 py-3 font-medium">Description</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/[0.035]">
                {rows.map((c) => (
                  <tr key={c.name} className="transition-colors hover:bg-white/[0.02]">
                    <td className="px-4 py-3.5 align-top">
                      <Link
                        href={`/c/${c.name}`}
                        className="inline-flex items-center gap-1 font-mono text-xs text-white hover:opacity-75"
                      >
                        <span>{c.name}</span>
                        <ArrowUpRight className="h-3 w-3 opacity-50" />
                      </Link>
                    </td>
                    <td className="hidden px-4 py-3.5 align-top font-mono text-xs text-zinc-500 sm:table-cell">
                      v{c.version}
                    </td>
                    <td className="hidden px-4 py-3.5 align-top font-mono text-xs text-zinc-500 md:table-cell">
                      {c.fileCount}
                    </td>
                    <td className="px-4 py-3.5 align-top text-xs leading-relaxed text-zinc-300">
                      {c.description}
                      {c.registryDeps.length > 0 ? (
                        <span className="ml-2 font-mono text-[11px] text-zinc-500">
                          needs {c.registryDeps.join(", ")}
                        </span>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-4 font-mono text-[11px] text-zinc-600">generated {index.generatedAt}</p>
        </div>
      </section>

      <Footer />
    </main>
  )
}
