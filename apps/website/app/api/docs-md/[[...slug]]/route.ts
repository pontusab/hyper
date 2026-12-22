import { FLAT_DOCS, findNavEntry, normalizeSlug } from "@/lib/docs"
import { readDocMarkdown } from "@/lib/docs-raw"
import { absoluteUrl } from "@/lib/site"

export const dynamic = "force-static"
export const dynamicParams = false

export function generateStaticParams() {
  return FLAT_DOCS.map((doc) => ({
    slug: doc.slug === "" ? [] : doc.slug.split("/"),
  }))
}

export async function GET(
  _req: Request,
  context: { readonly params: Promise<{ readonly slug?: string[] }> },
): Promise<Response> {
  const { slug } = await context.params
  const markdown = await readDocMarkdown(slug)
  const entry = findNavEntry(normalizeSlug(slug))
  if (markdown === null || entry === null) {
    return new Response("Not Found\n", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    })
  }
  return new Response(markdown, {
    status: 200,
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      // The HTML page is the version search engines should index.
      link: `<${absoluteUrl(entry.item.href)}>; rel="canonical"`,
      "cache-control": "public, max-age=300, stale-while-revalidate=3600",
    },
  })
}
