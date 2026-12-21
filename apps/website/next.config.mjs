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
