#!/usr/bin/env bun
/**
 * Runs `worker.ts` in workerd, the runtime behind Cloudflare Workers, and fails when a
 * component that supports Workers doesn't work there. Tests under Bun can't see a leftover `Bun.*` call.
 *
 *   bun run workers:check
 */

import { join } from "node:path"
import { Miniflare } from "miniflare"

const build = await Bun.build({
  entrypoints: [join(import.meta.dir, "worker.ts")],
  target: "node",
  format: "esm",
  external: ["cloudflare:workers"],
})
const [output] = build.outputs
if (!build.success || output === undefined) throw new AggregateError(build.logs, "build failed")

const miniflare = new Miniflare({
  workers: [
    {
      config: {
        name: "check",
        compatibilityDate: "2026-01-01",
        compatibilityFlags: ["nodejs_compat"],
        manifest: {
          mainModule: "worker.js",
          modules: { "worker.js": { type: "esm", contents: await output.text() } },
        },
        env: {
          GREETING: { type: "text", value: "hi" },
          KV: { type: "kv", id: "check" },
          STORES: { type: "durable-object", worker: "check", exportName: "Stores" },
        },
        exports: { Stores: { type: "durable-object", storage: "sqlite" } },
      },
    },
  ],
})

let failed = 0
try {
  const response = await fetch(await miniflare.ready)
  if (!response.ok) throw new Error(`the Worker failed: ${await response.text()}`)
  const results = (await response.json()) as Record<string, { expected: unknown; actual: unknown }>
  for (const [name, { expected, actual }] of Object.entries(results)) {
    const passed = Bun.deepEquals(actual, expected)
    if (!passed) failed++
    console.log(
      passed
        ? `✓ ${name}`
        : `✗ ${name}: got ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`,
    )
  }
} finally {
  await miniflare.dispose()
}
process.exit(failed === 0 ? 0 : 1)
