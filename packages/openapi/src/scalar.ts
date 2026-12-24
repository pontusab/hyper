/**
 * Scalar API Reference handler — self-contained HTML pointing at `/openapi.json`.
 * CDN-loaded ESM module; zero runtime dependencies and no bundling required.
 *
 * @see https://scalar.com/products/api-references/integrations/html-js
 */

// Pinned, so a new or compromised release can't change a deployed docs page.
export const DEFAULT_SCALAR_CDN_URL =
  "https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.89.0/esm.js"

export type ScalarTheme =
  | "alternate"
  | "default"
  | "moon"
  | "purple"
  | "solarized"
  | "bluePlanet"
  | "saturn"
  | "kepler"
  | "mars"
  | "deepSpace"
  | "laserwave"
  | "none"
  | (string & {})

export interface ScalarHtmlOptions {
  /** URL of the OpenAPI document (JSON or YAML). Default: `"/openapi.json"`. */
  readonly specUrl?: string
  /** HTML `<title>` for the documentation page. Default: `"API Reference"`. */
  readonly title?: string
  /** Scalar theme preset. Default: `"default"`. */
  readonly theme?: ScalarTheme
  /** Scalar layout style. Default: `"modern"`. */
  readonly layout?: "modern" | "classic"
  /** Enable or disable dark mode by default. */
  readonly darkMode?: boolean
  /** Optional Scalar CORS proxy URL (e.g. `"https://proxy.scalar.com"`). */
  readonly proxyUrl?: string
  /** Custom CDN URL for `@scalar/api-reference` ESM module. */
  readonly cdnUrl?: string
  /** Optional CSP nonce applied to `<meta property="csp-nonce">` and the module `<script>`. */
  readonly nonce?: string
  /** Additional Scalar API Reference configuration merged into `createApiReference(...)`. */
  readonly scalar?: Readonly<Record<string, unknown>>
}

export function scalarHtml(opts: ScalarHtmlOptions = {}): string {
  const spec = opts.specUrl ?? "/openapi.json"
  const title = opts.title ?? "API Reference"
  const cdnUrl = opts.cdnUrl ?? DEFAULT_SCALAR_CDN_URL

  const hasCustomSource =
    opts.specUrl === undefined &&
    opts.scalar !== undefined &&
    ("url" in opts.scalar || "content" in opts.scalar || "sources" in opts.scalar)

  const config: Record<string, unknown> = {
    ...opts.scalar,
    ...(!hasCustomSource && { url: spec }),
    ...(opts.theme !== undefined && { theme: opts.theme }),
    ...(opts.layout !== undefined && { layout: opts.layout }),
    ...(opts.darkMode !== undefined && { darkMode: opts.darkMode }),
    ...(opts.proxyUrl !== undefined && { proxyUrl: opts.proxyUrl }),
  }

  const escapedNonce = opts.nonce !== undefined ? escapeHtml(opts.nonce) : undefined
  const nonceMeta =
    escapedNonce !== undefined ? `\n  <meta property="csp-nonce" content="${escapedNonce}" />` : ""
  const nonceAttr = escapedNonce !== undefined ? ` nonce="${escapedNonce}"` : ""

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>${nonceMeta}
</head>
<body>
  <div id="app"></div>
  <script type="module"${nonceAttr}>
    import { createApiReference } from ${safeJsonForScript(cdnUrl)}

    createApiReference("#app", ${safeJsonForScript(config)})
  </script>
</body>
</html>`
}

export function safeJsonForScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029")
}

export function escapeHtml(s: string): string {
  return s.replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c] as string,
  )
}
