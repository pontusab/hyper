# @hyper/session

Signed-cookie session middleware for Hyper. Pluggable stores.

## Install

```bash
bunx hyper add session
```

Wires the alias `@hyper/session` to `src/hyper/session/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

```ts
import { Hyper } from "@hyper/core"
import { csrfGuard, session } from "@hyper/session"

export default new Hyper()
  .use(session({ secret: process.env.SESSION_SECRET! }))
  .use(csrfGuard())
  .get("/me", ({ ctx }) => ({ session: ctx.session }))
  .listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/session](https://hyperjs.ai/docs/packages/session)**.

## License

MIT
