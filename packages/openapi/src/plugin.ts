/**
 * openapiPlugin — exposes /openapi.json and /docs.
 *
 * Plugins don't add routes directly; the consumer mounts our two handlers
 * explicitly (`openapiHandlers(...)`) and the plugin wires default-on
 * cache headers for the spec URL.
 */

import type { HyperApp, HyperPlugin } from "@hyper/core"
import { type GenerateConfig, type OpenAPIDoc, generate } from "./generate.ts"
import { type ScalarHtmlOptions, scalarHtml } from "./scalar.ts"
import { swaggerHtml } from "./swagger.ts"

/** Interactive API documentation UI rendered by `openapiHandlers().docs`. */
export type OpenApiUi = "scalar" | "swagger"

export interface OpenApiPluginConfig extends GenerateConfig, ScalarHtmlOptions {
  /** Interactive API documentation UI to serve from `docs`. Default: `"scalar"`. */
  readonly ui?: OpenApiUi
}

export function openapiPlugin(_config: OpenApiPluginConfig = {}): HyperPlugin {
  return {
    name: "@hyper/openapi",
    build() {
      // Reserved for future dynamic-route registration.
    },
  }
}

const SPEC_INIT: ResponseInit = {
  headers: {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "public, max-age=60",
  },
}

const DOCS_INIT: ResponseInit = {
  headers: {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "public, max-age=60",
  },
}

/** Standalone handler pair users mount on their app. */
export function openapiHandlers(
  app: HyperApp,
  config: OpenApiPluginConfig = {},
): {
  spec: (req: Request) => Response
  docs: (req: Request) => Response
  doc: OpenAPIDoc
} {
  const doc = generate(app, config)
  const docJson = JSON.stringify(doc)
  const ui: OpenApiUi = config.ui ?? "scalar"
  const html =
    ui === "swagger"
      ? swaggerHtml({
          ...(config.specUrl !== undefined && { specUrl: config.specUrl }),
          ...(config.title !== undefined && { title: config.title }),
        })
      : scalarHtml({
          ...(config.specUrl !== undefined && { specUrl: config.specUrl }),
          ...(config.title !== undefined && { title: config.title }),
          ...(config.theme !== undefined && { theme: config.theme }),
          ...(config.layout !== undefined && { layout: config.layout }),
          ...(config.darkMode !== undefined && { darkMode: config.darkMode }),
          ...(config.proxyUrl !== undefined && { proxyUrl: config.proxyUrl }),
          ...(config.cdnUrl !== undefined && { cdnUrl: config.cdnUrl }),
          ...(config.nonce !== undefined && { nonce: config.nonce }),
          ...(config.scalar !== undefined && { scalar: config.scalar }),
        })
  return {
    doc,
    spec: () => new Response(docJson, SPEC_INIT),
    docs: () => new Response(html, DOCS_INIT),
  }
}
