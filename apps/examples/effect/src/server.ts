import { HyperServer, serverLayer } from "@hyper/effect"
import { Console, Effect } from "effect"
import { api } from "./app.ts"

/**
 * Pure Effect entry point — boots Hyper as a scoped `Layer<HyperServer>`
 * and gracefully drains + disposes every Effect Layer resource on SIGINT/SIGTERM.
 */
const port = Number(Bun.env.PORT ?? 3000)

const ServerLive = serverLayer(api, { port, banner: true })

const main = Effect.gen(function* () {
  const srv = yield* HyperServer
  yield* Console.log(`Effect Task API listening on http://localhost:${srv?.port ?? port}`)
  yield* Effect.never
}).pipe(Effect.provide(ServerLive))

await Effect.runPromise(main)
