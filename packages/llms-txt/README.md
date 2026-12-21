# @hyper/llms-txt

Auto-generates and serves pre-rendered `/llms.txt` and `/llms-full.txt` Markdown documentation directly from your Hyper route graph — compiled once at boot for zero per-request overhead.

## Install

```bash
bunx hyper add llms-txt
```

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { llmsTxtPlugin } from "@hyper/llms-txt"

export default new Hyper()
  .use(
    llmsTxtPlugin({
      title: "Acme API",
      description: "Production billing and customer API.",
      baseUrl: "https://api.acme.dev",
      auth: "Pass `Authorization: Bearer <token>` on all `/v1/*` routes.",
    }),
  )
  .get("/v1/users", { meta: { name: "List users", tags: ["Users"] } }, () => ok([]))
```

## License

MIT
