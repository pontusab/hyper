# @hyper/inngest

Serve durable [Inngest](https://inngest.com) functions and background workflows on Hyper.

## Install

```bash
hyper add inngest
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { inngest } from "@hyper/inngest"
import { Inngest } from "inngest"

const client = new Inngest({ id: "my-app" })

const sendWelcome = client.createFunction(
  { id: "send-welcome", triggers: [{ event: "app/user.created" }] },
  async ({ event, step }) => {
    await step.sleep("wait-a-bit", "5m")
    return { sentTo: event.data.email }
  },
)

export default new Hyper().use(inngest({ client, functions: [sendWelcome] }))
```
