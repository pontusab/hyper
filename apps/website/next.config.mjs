import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { wgslTurbopackRule } from "@vgpu/wgsl/next"

const __dirname = dirname(fileURLToPath(import.meta.url))

/**
 * `apps/website/` lives in a Bun workspace — its `next` install resolves up
 * to the repo root's hoisted `node_modules`. Pin `outputFileTracingRoot` so
 * the Next.js CLI doesn't probe parent directories looking for a second
 * lockfile.
 *
 * @type {import("next").NextConfig}
 */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  outputFileTracingRoot: join(__dirname, "../.."),
  async headers() {
    return [
      {
        source: "/fonts/:path*",
        headers: [
          { key: "cache-control", value: "public, max-age=604800, stale-while-revalidate=86400" },
        ],
      },
      {
        source: "/og-hero.mp4",
        headers: [
          { key: "cache-control", value: "public, max-age=604800, stale-while-revalidate=86400" },
        ],
      },
    ]
  },
  async redirects() {
    return [
      {
        source: "/registry",
        destination: "/docs/packages",
        permanent: true,
      },
      {
        source: "/c/:name",
        destination: "/docs/packages/:name",
        permanent: true,
      },
    ]
  },
  async rewrites() {
    return [
      {
        source: "/docs.md",
        destination: "/api/docs-md",
      },
      {
        source: "/docs/:path*.md",
        destination: "/api/docs-md/:path*",
      },
    ]
  },
  turbopack: {
    rules: {
      "*.wgsl": wgslTurbopackRule({ minify: true }),
    },
  },
  webpack(config) {
    config.module ??= {}
    config.module.rules ??= []
    config.module.rules.push({
      test: /\.wgsl$/,
      loader: "@vgpu/wgsl/loader-webpack",
      options: { minify: true },
    })
    return config
  },
}

export default nextConfig
