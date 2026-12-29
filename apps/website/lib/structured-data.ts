import { absoluteUrl, DESCRIPTION, REPO_URL, SITE_NAME, SITE_URL } from "./site"

const AUTHOR_ID = `${SITE_URL}/#author`
const WEBSITE_ID = `${SITE_URL}/#website`
const SOFTWARE_ID = `${SITE_URL}/#software`

const author = {
  "@type": "Person",
  "@id": AUTHOR_ID,
  name: "Pontus Abrahamsson",
  url: "https://github.com/pontusab",
  sameAs: ["https://github.com/pontusab", "https://x.com/pontusab"],
}

export function homeJsonLd() {
  return {
    "@context": "https://schema.org",
    "@graph": [
      author,
      {
        "@type": "WebSite",
        "@id": WEBSITE_ID,
        name: SITE_NAME,
        alternateName: ["Hyper.js", "hyperjs"],
        url: SITE_URL,
        description: DESCRIPTION,
        inLanguage: "en",
        publisher: { "@id": AUTHOR_ID },
      },
      {
        "@type": "SoftwareSourceCode",
        "@id": SOFTWARE_ID,
        name: SITE_NAME,
        description: DESCRIPTION,
        url: SITE_URL,
        codeRepository: REPO_URL,
        programmingLanguage: "TypeScript",
        runtimePlatform: ["Bun", "Node.js", "Cloudflare Workers"],
        license: "https://opensource.org/license/mit",
        author: { "@id": AUTHOR_ID },
        sameAs: [REPO_URL, "https://www.npmjs.com/package/create-hyper"],
      },
    ],
  }
}

export function docJsonLd({
  title,
  description,
  path,
}: {
  readonly title: string
  readonly description: string
  readonly path: string
}) {
  const url = absoluteUrl(path)
  const crumbs = [
    { name: SITE_NAME, path: "/" },
    { name: "Docs", path: "/docs" },
    ...(path.startsWith("/docs/packages") ? [{ name: "Packages", path: "/docs/packages" }] : []),
  ].filter((crumb) => crumb.path !== path)

  return {
    "@context": "https://schema.org",
    "@graph": [
      author,
      {
        "@type": "TechArticle",
        "@id": `${url}#article`,
        headline: title,
        description,
        url,
        mainEntityOfPage: url,
        inLanguage: "en",
        author: { "@id": AUTHOR_ID },
        isPartOf: { "@type": "WebSite", "@id": WEBSITE_ID, name: SITE_NAME, url: SITE_URL },
        about: { "@type": "SoftwareSourceCode", "@id": SOFTWARE_ID, name: SITE_NAME },
      },
      {
        "@type": "BreadcrumbList",
        itemListElement: [...crumbs, { name: title, path }].map((crumb, i) => ({
          "@type": "ListItem",
          position: i + 1,
          name: crumb.name,
          item: absoluteUrl(crumb.path),
        })),
      },
    ],
  }
}
