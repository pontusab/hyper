# @hyper/sentry

Reports unexpected errors to [Sentry](https://sentry.io), named after the route.

## Install

```bash
bunx hyper add sentry
```

## Usage

```ts
import "./instrument"
import { Hyper } from "@hyper/core"
import { sentry } from "@hyper/sentry"
import * as Sentry from "@sentry/bun"

export default new Hyper()
  .use(sentry(Sentry, { user: ({ ctx }) => ctx.auth?.current && { id: ctx.auth.current.user.id } }))
  .get("/", () => ({ ok: true }))
```

See the [documentation](https://hyperjs.ai/docs/packages/sentry) for all options.

## License

MIT
