import { readDocMarkdown } from "@/lib/docs-raw"

export async function GET(
  _req: Request,
  context: { readonly params: Promise<{ readonly slug?: string[] }> },
): Promise<Response> {
  const { slug } = await context.params
  const markdown = await readDocMarkdown(slug)
  if (markdown === null) {
    return new Response("Not Found\n", {
      status: 404,
      headers: { "content-type": "text/plain; charset=utf-8" },
    })
  }
  return new Response(markdown, {
    status: 200,
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      "cache-control": "public, max-age=300, stale-while-revalidate=3600",
    },
  })
}
