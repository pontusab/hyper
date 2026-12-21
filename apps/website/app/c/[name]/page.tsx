import { ArrowLeft } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { CodePanel } from "@/components/code-panel"
import { Footer } from "@/components/footer"
import { Letterhead } from "@/components/letterhead"
import { loadManifests } from "@/lib/manifests"
import { renderMarkdown } from "@/lib/markdown"

interface PageProps {
  readonly params: Promise<{ readonly name: string }>
}

export const revalidate = 300

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { name } = await params
  const { byName } = await loadManifests()
  const m = byName.get(name)
  if (!m) return { title: "Not found" }
  return {
    title: `${m.name}`,
    description: m.description,
    alternates: { canonical: `https://hyperjs.ai/c/${m.name}` },
  }
}

export async function generateStaticParams(): Promise<{ name: string }[]> {
  const { components } = await loadManifests()
  return components.map((c) => ({ name: c.name }))
}

export default async function ComponentPage({ params }: PageProps) {
  const { name } = await params
  const { byName } = await loadManifests()
  const m = byName.get(name)
  if (!m) notFound()

  const readmeHtml = m.readme ? renderMarkdown(m.readme) : ""

  const peerDeps = Object.entries(m.peerDeps)
  const optionalPeers = Object.entries(m.optionalPeerDeps)
  const envVars = Object.entries(m.envVars ?? {})

  return (
    <main className="min-h-screen bg-black text-white">
      <Letterhead />

      <section className="border-b border-white/[0.04] pt-26 pb-14 sm:pt-30 sm:pb-18">
        <div className="mx-auto max-w-4xl px-6">
          <Link
            href="/registry"
            className="inline-flex items-center gap-1.5 font-mono text-xs text-zinc-500 transition-colors hover:text-white"
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            <span>Back to registry</span>
          </Link>

          <div className="mt-6 flex flex-wrap items-baseline gap-3">
            <h1 className="font-mono text-3xl font-medium tracking-tight text-white">{m.name}</h1>
            <span className="font-mono text-xs text-zinc-500">v{m.version}</span>
          </div>

          <p className="mt-3 max-w-2xl text-sm leading-relaxed text-zinc-400">{m.description}</p>

          <div className="mt-6 max-w-xl">
            <CodePanel
              filename="terminal"
              code={`bunx hyper add ${m.name}`}
              running={`Copies ${m.files.length} file${m.files.length === 1 ? "" : "s"} into src/hyper/${m.name}/`}
            />
          </div>
        </div>
      </section>

      <section className="border-b border-white/[0.04] py-12">
        <div className="mx-auto grid max-w-4xl grid-cols-1 gap-8 px-6 md:grid-cols-2">
          <div className="border border-white/[0.04] bg-[#060606] p-5">
            <h2 className="font-mono text-xs uppercase tracking-wider text-zinc-500">
              Dependencies
            </h2>
            <ul className="mt-4 space-y-2.5 text-xs text-zinc-300">
              <li>
                <span className="text-zinc-500">registry:</span>{" "}
                {m.registryDeps.length === 0 ? (
                  <span className="text-zinc-600">none</span>
                ) : (
                  m.registryDeps.map((d, i) => (
                    <span key={d}>
                      {i > 0 ? ", " : ""}
                      <Link href={`/c/${d}`} className="ic hover:text-white">
                        {d}
                      </Link>
                    </span>
                  ))
                )}
              </li>
              {peerDeps.length > 0 ? (
                <li>
                  <span className="text-zinc-500">peers:</span>{" "}
                  {peerDeps.map(([k, v], i) => (
                    <span key={k}>
                      {i > 0 ? ", " : ""}
                      <span className="ic">
                        {k}@{v}
                      </span>
                    </span>
                  ))}
                </li>
              ) : null}
              {optionalPeers.length > 0 ? (
                <li>
                  <span className="text-zinc-500">optional:</span>{" "}
                  {optionalPeers.map(([k, v], i) => (
                    <span key={k}>
                      {i > 0 ? ", " : ""}
                      <span className="ic">
                        {k}@{v}
                      </span>
                    </span>
                  ))}
                </li>
              ) : null}
              {envVars.length > 0 ? (
                <li>
                  <span className="text-zinc-500">env:</span>{" "}
                  {envVars.map(([k], i) => (
                    <span key={k}>
                      {i > 0 ? ", " : ""}
                      <span className="ic">{k}</span>
                    </span>
                  ))}
                </li>
              ) : null}
            </ul>
          </div>

          <div className="border border-white/[0.04] bg-[#060606] p-5">
            <h2 className="font-mono text-xs uppercase tracking-wider text-zinc-500">
              Files ({m.files.length})
            </h2>
            <ul className="mt-4 max-h-48 space-y-1.5 overflow-y-auto font-mono text-xs text-zinc-300">
              {m.files.map((f) => (
                <li key={f.path}>{f.target ? `${f.path} → ${f.target}` : f.path}</li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      {readmeHtml ? (
        <section className="border-b border-white/[0.04] py-12">
          <div className="mx-auto max-w-4xl px-6">
            <h2 className="mb-6 font-mono text-xs uppercase tracking-wider text-zinc-500">
              Documentation
            </h2>
            <div
              className="md"
              // biome-ignore lint/security/noDangerouslySetInnerHtml: trusted source
              dangerouslySetInnerHTML={{ __html: readmeHtml }}
            />
          </div>
        </section>
      ) : null}

      <section className="border-b border-white/[0.04] py-10">
        <div className="mx-auto max-w-4xl px-6">
          <h2 className="font-mono text-xs uppercase tracking-wider text-zinc-500">Manifest</h2>
          <ul className="mt-3 space-y-1.5 text-xs text-zinc-400">
            <li>
              <Link href={`/r/${m.name}.json`} className="ic hover:text-white">
                /r/{m.name}.json
              </Link>{" "}
              — latest
            </li>
            <li>
              <Link href={`/r/${m.name}@${m.version}.json`} className="ic hover:text-white">
                /r/{m.name}@{m.version}.json
              </Link>{" "}
              — immutable
            </li>
          </ul>
        </div>
      </section>

      <Footer />
    </main>
  )
}
