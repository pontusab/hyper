import type { MetadataRoute } from "next"
import { absoluteUrl } from "@/lib/site"

/** Open to every crawler, including AI search bots (GPTBot, ClaudeBot, PerplexityBot). */
export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: "*", allow: "/" },
    sitemap: absoluteUrl("/sitemap.xml"),
  }
}
