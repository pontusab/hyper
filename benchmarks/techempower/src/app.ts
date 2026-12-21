/**
 * Official TechEmpower Framework Benchmarks (TFB) entry for Hyper.
 *
 * Implements the TFB PlainText and JSON serialization tests per spec:
 * - GET /plaintext -> 200 text/plain;charset=utf-8, body "Hello, World!"
 * - GET /json      -> 200 application/json;charset=utf-8, freshly serialized
 *                     {"message":"Hello, World!"} on every request
 *
 * Spawns one SO_REUSEPORT worker per CPU core on Linux (or runs single-process
 * when `TFB_WORKER=1` or `TFB_WORKERS=1`). Compile ahead-of-time with:
 *
 *   bun compile --production --trim src/app.ts --outfile hyper-tfb
 */

import { availableParallelism } from "node:os"
import { Hyper } from "@hyper/core"

const port = Number(process.env.PORT ?? 8080)
const isWorker = process.env.TFB_WORKER === "1"
const requestedWorkers = Number(process.env.TFB_WORKERS ?? availableParallelism())

if (!isWorker && requestedWorkers > 1) {
  const execPath = process.execPath
  const isCompiledBinary =
    !execPath.endsWith("/bun") && !execPath.endsWith("\\bun.exe") && process.argv[1] === undefined
  const cmd = isCompiledBinary ? [execPath] : [execPath, ...process.argv.slice(1)]

  const children = Array.from({ length: requestedWorkers }, () =>
    Bun.spawn(cmd, {
      env: { ...process.env, TFB_WORKER: "1", PORT: String(port) },
      stdout: "inherit",
      stderr: "inherit",
    }),
  )

  const shutdown = () => {
    for (const child of children) child.kill()
    process.exit(0)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)

  await Promise.all(children.map((c) => c.exited))
} else {
  const app = new Hyper({ security: { headers: false, rejectMethodOverride: false } })
    .get("/plaintext", () => "Hello, World!")
    .get("/json", () => ({ message: "Hello, World!" }))

  app.listen({
    port,
    hostname: "0.0.0.0",
    reusePort: true,
    development: false,
  })
}
