/**
 * Swagger UI handler — self-contained HTML + redirect to /openapi.json.
 * CDN-loaded; no bundling required.
 */

import { escapeHtml, safeJsonForScript } from "./scalar.ts"

export interface SwaggerHtmlOptions {
  readonly specUrl?: string
  readonly title?: string
  /** Optional CSP nonce applied to inline `<style>` and `<script>` tags. */
  readonly nonce?: string
}

export function swaggerHtml(opts: SwaggerHtmlOptions = {}): string {
  const spec = opts.specUrl ?? "/openapi.json"
  const title = opts.title ?? "API Docs"
  const nonceAttr = opts.nonce !== undefined ? ` nonce="${escapeHtml(opts.nonce)}"` : ""
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.36.0/swagger-ui.css">
  <style${nonceAttr}>body { margin: 0 }</style>
</head>
<body>
  <div id="ui"></div>
  <script src="https://cdn.jsdelivr.net/npm/swagger-ui-dist@5.36.0/swagger-ui-bundle.js"></script>
  <script${nonceAttr}>
    window.ui = SwaggerUIBundle({
      url: ${safeJsonForScript(spec)},
      dom_id: "#ui",
      deepLinking: true,
      docExpansion: "list",
    })
  </script>
</body>
</html>`
}
