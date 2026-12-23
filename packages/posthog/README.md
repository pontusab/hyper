# @hyper/posthog

[PostHog](https://posthog.com) events and error tracking, tied to the signed-in user.

## Install

```bash
bunx hyper add posthog
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { posthog } from "@hyper/posthog"
import { PostHog } from "posthog-node"

const client = new PostHog(process.env.POSTHOG_API_KEY!, { host: process.env.POSTHOG_HOST })

export default new Hyper()
  .use(posthog(client, { distinctId: ({ ctx }) => ctx.auth?.current?.user.id }))
  .post("/projects", ({ ctx }) => {
    ctx.posthog?.capture("project created", { plan: "pro" })
    return { ok: true }
  })
```

See the [documentation](https://hyperjs.ai/docs/packages/posthog) for all options.

## License

MIT
