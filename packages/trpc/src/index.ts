/**
 * @hyper/trpc — two-way bridge.
 *
 *  - `trpcHandler(router)` — call a tRPC router's procedures from a Hyper route.
 *  - `trpcToHyper(router)` — convert a tRPC router to an array of Hyper routes.
 *
 * The bridge is structurally typed so @hyper/trpc loads without @trpc/server
 * installed. Users pass their real router and we narrow at the call site.
 */

export { sharedCtxMiddleware, trpcHandler, trpcPlugin } from "./bridge.ts"
export { trpcToHyper } from "./to-hyper.ts"
export type { TrpcBridgeOptions, TrpcRouterLike, TrpcToHyperOptions } from "./types.ts"
