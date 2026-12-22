# @hyper/client

Typed RPC client + codegen for Hyper apps. Optional TanStack Query bindings at `@hyper/client/tanstack-query`.

## Install

```bash
bunx hyper add client
```

Wires the alias `@hyper/client` to `src/hyper/client/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

Runtime client:

```ts
import { createClient, fetchTransport } from "@hyper/client"

const c = createClient(fetchTransport({ baseUrl: "https://api.example.com" }))

const res = await c.call({ method: "GET", path: "/users/:id", params: { id: "abc" } })
```

Type-safe client via codegen:

```bash
bun x hyper client ./src/generated
```

```ts
import { api } from "./generated/client.js"
const me = await api.users.get<User>({ params: { id: "abc" } })
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/client](https://hyperjs.ai/docs/packages/client)**.

## License

MIT
