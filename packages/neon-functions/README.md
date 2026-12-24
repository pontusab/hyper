# @hyper/neon-functions

Run a Hyper app on [Neon Functions](https://neon.com/docs/compute/functions/overview), which use Node 24 instead of Bun.

## Install

```bash
hyper add neon-functions
```

## Usage

```ts
import { toNeon } from "@hyper/neon-functions"
import app from "../src/app.ts"

export default toNeon(app)
```

Export your app without calling `.listen()`, because Neon starts the HTTP server for you. The [Neon hosting guide](https://hyperjs.ai/docs/hosting/neon) covers setup, deployment, and the differences from Bun hosts.
