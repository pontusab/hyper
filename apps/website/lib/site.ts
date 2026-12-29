import type { Metadata } from "next"

export const SITE_URL = "https://hyperjs.ai"
export const SITE_NAME = "Hyper"
export const REPO_URL = "https://github.com/pontusab/hyper"

/** Same copy as the hero headline and description in `components/hero.tsx`. */
export const HOME_HEADLINE = "Build high-performance APIs with code you own"
export const HOME_TITLE = `${SITE_NAME} — ${HOME_HEADLINE}`
export const DESCRIPTION =
  "Built on Web Standards, tuned for native speed on Bun, Node.js, and Cloudflare Workers. Add only what you need, copied straight into your repo."

export const OG_IMAGE = {
  url: "/opengraph-image.png",
  width: 1200,
  height: 630,
  alt: HOME_TITLE,
}

export const OG_HERO_VIDEO = {
  url: `${SITE_URL}/og-hero.mp4`,
  secureUrl: `${SITE_URL}/og-hero.mp4`,
  type: "video/mp4",
  width: 1200,
  height: 630,
}

export function absoluteUrl(path: string): string {
  return path === "/" ? SITE_URL : `${SITE_URL}${path}`
}

/**
 * Metadata for a single page. Next merges `openGraph` and `twitter` shallowly, so
 * each page has to restate the full objects or it inherits the homepage's URL and title.
 */
export function pageMetadata({
  title,
  description,
  path,
  markdownPath,
  ogImage,
}: {
  readonly title: string
  readonly description: string
  readonly path: string
  readonly markdownPath?: string
  readonly ogImage?: { readonly url: string; readonly alt: string }
}): Metadata {
  const socialTitle = `${title} · ${SITE_NAME}`
  const image = ogImage
    ? { url: ogImage.url, width: 1200, height: 630, alt: ogImage.alt }
    : OG_IMAGE
  return {
    title,
    description,
    alternates: {
      canonical: absoluteUrl(path),
      ...(markdownPath ? { types: { "text/markdown": absoluteUrl(markdownPath) } } : {}),
    },
    openGraph: {
      title: socialTitle,
      description,
      type: "article",
      url: absoluteUrl(path),
      siteName: SITE_NAME,
      images: [image],
    },
    twitter: {
      card: "summary_large_image",
      title: socialTitle,
      description,
      creator: "@pontusab",
      images: [image],
    },
  }
}
