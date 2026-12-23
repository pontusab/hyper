# @hyper/mcp

Model Context Protocol (MCP) adapter for Hyper — turn any Hyper app into an MCP server.

## Install

```bash
bunx hyper add mcp
```

Wires the alias `@hyper/mcp` to `src/hyper/mcp/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { mcpServer } from "@hyper/mcp"

const app = new Hyper().get("/ping", () => ok({ pong: true }))

const server = mcpServer(app.build())
Bun.serve({ port: 5174, fetch: server.handle })
```

Pass `oauth` to enable OAuth 2.1 Resource Server protection (RFC 9728 `/.well-known/oauth-protected-resource` discovery, RFC 8707 audience binding, and RFC 6750 Bearer `WWW-Authenticate` / `toolScopes` challenges).

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/mcp](https://hyperjs.ai/docs/packages/mcp)**.

## License

MIT
