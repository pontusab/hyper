import { ArrowLeft, ArrowUpRight, ChevronDown } from "lucide-react"
import type { Metadata } from "next"
import Link from "next/link"
import { notFound } from "next/navigation"
import { CodePanel } from "@/components/code-panel"
import { CreateCommand } from "@/components/create-command"
import { Footer } from "@/components/footer"
import { Letterhead } from "@/components/letterhead"
import { moduleInfo } from "@/components/module-grid"
import { loadManifests, type Manifest } from "@/lib/manifests"
import { markdownBlocks } from "@/lib/markdown"

interface PageProps {
  readonly params: Promise<{ readonly name: string }>
}

export const revalidate = 300

async function getModule(params: PageProps["params"]) {
  const { name } = await params
  const { byName } = await loadManifests()
  const entry = byName.get(name)
  if (!entry) notFound()
  return entry
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const entry = await getModule(params)
  const { label, summary } = moduleInfo(entry)
  return {
    title: label,
    description: summary,
    alternates: { canonical: `https://hyperjs.ai/c/${entry.name}` },
  }
}

export async function generateStaticParams() {
  const { components } = await loadManifests()
  return components.map(({ name }) => ({ name }))
}

function Usage({ entry }: { readonly entry: Manifest }) {
  if (entry.name === "agent-rules") {
    return (
      <p className="text-center text-sm leading-relaxed text-zinc-400">
        Commit <code>AGENTS.md</code> and <code>.cursor/rules/hyper.md</code> so your team’s agents
        use the same rules.
      </p>
    )
  }

  // Package READMEs repeat the title, install command and repository links.
  const readme = entry.readme.replace(/\r\n?/g, "\n")
  const usage = readme.split(/^## Usage$/m)[1] ?? readme.replace(/^# .*\n/, "")
  const [examples] = usage.split(/^## (?:Docs|License)$/m)
  if (!examples?.trim()) return null

  return (
    <section aria-label="Usage" className="space-y-5">
      {markdownBlocks(examples).map((block) =>
        typeof block === "string" ? (
          <div
            key={block}
            className="md"
            // biome-ignore lint/security/noDangerouslySetInnerHtml: rendered from bundled READMEs
            dangerouslySetInnerHTML={{ __html: block }}
          />
        ) : (
          <CodePanel
            key={block.code}
            filename={
              block.lang === "ts" ? "TypeScript" : block.lang === "bash" ? "Terminal" : block.lang
            }
            code={block.code}
          />
        ),
      )}
    </section>
  )
}

function ModuleDetails({ entry }: { readonly entry: Manifest }) {
  const { name, version, registryDeps, files } = entry
  const packages = [
    ...Object.entries(entry.peerDeps).map(([pkg, range]) => `${pkg}@${range}`),
    ...Object.entries(entry.optionalPeerDeps).map(([pkg, range]) => `${pkg}@${range} (optional)`),
  ]
  const env = Object.keys(entry.envVars ?? {})

  return (
    <details className="group border-y-[0.5px] border-white/8 text-sm text-zinc-400">
      <summary className="flex cursor-pointer items-center gap-3 py-5 transition-colors hover:text-white">
        Details
        <span className="ml-auto font-mono text-xs">v{version}</span>
        <ChevronDown className="size-4 group-open:rotate-180 motion-safe:transition-transform" />
      </summary>
      <dl className="grid gap-x-8 gap-y-2 pb-6 sm:grid-cols-[9rem_1fr] sm:gap-y-5 [&_dd]:mb-3 [&_dd]:text-zinc-200 sm:[&_dd]:mb-0">
        {registryDeps.length > 0 && (
          <>
            <dt>Requires</dt>
            <dd className="flex flex-wrap gap-3">
              {registryDeps.map((dep) => (
                <Link key={dep} href={`/c/${dep}`} className="hover:underline">
                  {dep}
                </Link>
              ))}
            </dd>
          </>
        )}
        {packages.length > 0 && (
          <>
            <dt>Peer dependencies</dt>
            <dd className="font-mono text-xs">{packages.join(", ")}</dd>
          </>
        )}
        {env.length > 0 && (
          <>
            <dt>Environment</dt>
            <dd className="font-mono text-xs">{env.join(", ")}</dd>
          </>
        )}
        <dt>Files ({files.length})</dt>
        <dd>
          <ul className="space-y-1 font-mono text-xs leading-5 wrap-anywhere">
            {files.map((file) => (
              <li key={file.path}>{file.target?.replace(/^@root\//, "") ?? file.path}</li>
            ))}
          </ul>
        </dd>
        <dt>Manifest</dt>
        <dd className="flex gap-5">
          <a href={`/r/${name}.json`} className="inline-flex items-center gap-1 hover:underline">
            Latest <ArrowUpRight className="size-3.5" />
          </a>
          <a
            href={`/r/${name}@${version}.json`}
            className="inline-flex items-center gap-1 hover:underline"
          >
            v{version} <ArrowUpRight className="size-3.5" />
          </a>
        </dd>
      </dl>
    </details>
  )
}

export default async function ComponentPage({ params }: PageProps) {
  const entry = await getModule(params)
  const { label, summary } = moduleInfo(entry)
  const openapi = entry.name === "openapi"

  return (
    <main className="min-h-screen bg-black text-white">
      <Letterhead />
      <article className="mx-auto max-w-3xl px-6 pt-24 pb-20 sm:pt-32 sm:pb-28">
        <header className="home-heading">
          <Link
            href="/registry"
            className="inline-flex items-center gap-1.5 text-sm text-zinc-400 transition-colors hover:text-white"
          >
            <ArrowLeft className="size-3.5" /> Registry
          </Link>
          <div>
            <h1>{label}</h1>
            <p className="mt-3 text-sm text-balance text-zinc-400 sm:text-base">{summary}</p>
          </div>
          <CreateCommand
            command={`bunx hyper add ${entry.name}${openapi ? " openapi-zod" : ""}`}
            className="max-w-sm"
          />
          {openapi && (
            <p className="text-sm text-zinc-400">
              Using{" "}
              <Link className="text-white hover:underline" href="/c/openapi-arktype">
                ArkType
              </Link>{" "}
              or{" "}
              <Link className="text-white hover:underline" href="/c/openapi-valibot">
                Valibot
              </Link>
              ?
            </p>
          )}
        </header>
        <div className="space-y-10 pt-4">
          <Usage entry={entry} />
          <ModuleDetails entry={entry} />
        </div>
      </article>
      <Footer />
    </main>
  )
}
