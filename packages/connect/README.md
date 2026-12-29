# @hyper/connect

Serve [Connect](https://connectrpc.com) and gRPC-Web Protobuf services alongside REST routes on the same Hyper port, inside Hyper's normal middleware, auth, rate-limit, `ctx`, and security-header pipeline.

## Install

```bash
hyper add connect
bun add @connectrpc/connect @bufbuild/protobuf
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { connect, getHyperContext } from "@hyper/connect"
import { ElizaService } from "./gen/eliza_pb.ts"

export default new Hyper()
  .decorate(() => ({ appName: "hyper-demo" }))
  .use(
    connect({
      routes(router) {
        router.service(ElizaService, {
          say(req, context) {
            const ctx = getHyperContext<{ appName: string }>(context)
            return { sentence: `[${ctx.appName}] You said: ${req.sentence}` }
          },
        })
      },
    }),
  )
```

## Protocol support

| Protocol                                                        | Support                                                                                                                                                                                                                                                    |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connect (JSON & Protobuf, unary & server streaming, GET & POST) | Supported                                                                                                                                                                                                                                                  |
| gRPC-Web (unary & server streaming)                             | Supported                                                                                                                                                                                                                                                  |
| Native gRPC (`application/grpc`)                                | Rejected with `415 Unsupported Media Type` by default — Fetch `Response` objects (`Bun.serve`, Cloudflare Workers, Web Fetch) cannot emit HTTP/2 response trailers. Use Connect/gRPC-Web, an Envoy proxy, or `@connectrpc/connect-node` over `node:http2`. |
