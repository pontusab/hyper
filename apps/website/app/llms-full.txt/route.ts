import { buildLlmsFullTxt } from "@/lib/docs-raw"

export const dynamic = "force-static"

export async function GET(): Promise<Response> {
  const body = await buildLlmsFullTxt()
  return new Response(body, {
    status: 200,
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      "cache-control": "public, max-age=300, stale-while-revalidate=3600",
    },
  })
}
