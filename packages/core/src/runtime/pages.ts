/**
 * Tree-shakable Bun `HTMLBundle` page runtime (`PAGE_RUNTIME`) for `Hyper.page()`
 * and standalone `page(path, bundle)`.
 */

import type {
  BunRouteHandler,
  BunRoutes,
  HtmlBundleLike,
  PageEntry,
  PageRuntime,
  Route,
} from "../types.ts"
import { isBunNativePath } from "./router.ts"

/** Validate that a value is a Bun `HTMLBundle` produced by `import index from "./index.html"`. */
export function assertValidHtmlBundle(
  path: string,
  bundle: unknown,
): asserts bundle is HtmlBundleLike {
  if (
    typeof bundle !== "object" ||
    bundle === null ||
    typeof (bundle as { readonly index?: unknown }).index !== "string" ||
    (bundle as { readonly index: string }).index.length === 0
  ) {
    throw new Error(
      `Hyper.page("${path}"): expected a Bun HTMLBundle. ` +
        "Why: `.page()` mounts Bun's statically-imported HTML entrypoint for bundling, HMR, and single-binary embedding. " +
        'Fix: import the HTML file directly (`import index from "./web/index.html"`) and pass `index`.',
    )
  }
}

/** Validate page entries and reject duplicate page paths or API route collisions. */
export function validatePages(
  pages: readonly PageEntry[],
  routes: readonly Route[],
): readonly PageEntry[] {
  const seenPagePaths = new Set<string>()
  const routePaths = new Set<string>()
  for (let i = 0; i < routes.length; i++) routePaths.add(routes[i]!.path)

  const out: PageEntry[] = []
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i]!
    assertValidHtmlBundle(p.path, p.bundle)
    if (seenPagePaths.has(p.path) || routePaths.has(p.path)) {
      throw new Error(`Duplicate route/page path: ${p.path}`)
    }
    seenPagePaths.add(p.path)
    out.push(p)
  }
  return Object.freeze(out)
}

/** Match a pathname against mounted pages: exact match first, then longest `/*` prefix. */
export function matchPage(pages: readonly PageEntry[], pathname: string): PageEntry | null {
  let bestWild: PageEntry | null = null
  let bestLen = -1
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i]!
    if (p.path === pathname) return p
    if (p.path.endsWith("/*")) {
      const prefix = p.path.slice(0, -2)
      const hits = prefix === "" || pathname === prefix || pathname.startsWith(`${prefix}/`)
      if (hits && prefix.length > bestLen) {
        bestWild = p
        bestLen = prefix.length
      }
    }
  }
  return bestWild
}

/** Build an HTML `Response` for `app.fetch()` fallback parity. */
export function pageFetchResponse(page: PageEntry, isHead: boolean): Response {
  return new Response(isHead ? null : Bun.file(page.bundle.index), {
    headers: { "content-type": "text/html; charset=utf-8" },
  })
}

/**
 * Mount `HTMLBundle` pages onto a `Bun.serve({ routes })` map, adding method-agnostic
 * `fetch` delegators for API paths whenever a wildcard page could otherwise swallow them.
 */
export function mountPagesOnBunRoutes(
  map: BunRoutes,
  pages: readonly PageEntry[],
  routePaths: readonly string[],
  fetchFallback: BunRouteHandler,
): void {
  let hasWildcard = false
  for (let i = 0; i < pages.length; i++) {
    if (pages[i]!.path.includes("*")) {
      hasWildcard = true
      break
    }
  }
  if (hasWildcard) {
    for (let i = 0; i < routePaths.length; i++) {
      const path = routePaths[i]!
      if (map[path] === undefined && (isBunNativePath(path) || path.endsWith("/*"))) {
        map[path] = fetchFallback
      }
    }
  }
  for (let i = 0; i < pages.length; i++) {
    const p = pages[i]!
    map[p.path] = p.bundle
  }
}

export const PAGE_RUNTIME: PageRuntime = {
  validatePages,
  matchPage,
  pageFetchResponse,
  mountPagesOnBunRoutes,
}

/** Create a standalone `PageEntry` for `app({ pages: [page("/*", index)] })`. */
export function page(path: string, bundle: HtmlBundleLike): PageEntry {
  assertValidHtmlBundle(path, bundle)
  return { path, bundle, runtime: PAGE_RUNTIME }
}
