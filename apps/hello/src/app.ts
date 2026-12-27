import { Hyper, STRICT_SECURITY, ok } from "@hyper/core"

export default new Hyper({ security: STRICT_SECURITY })
  .get("/health", () => ({ ok: true, at: new Date().toISOString() }))
  .get("/hello/:name", ({ params }) => ok({ message: `Hello, ${params.name}!` }))
