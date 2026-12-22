# @hyper/auth-jwt

JWT auth plugin for Hyper — bearer-token verification with a shared secret, a public key, or a JWKS endpoint, and typed `ctx.user`.

## Install

```bash
bunx hyper add auth-jwt
```

Wires the alias `@hyper/auth-jwt` to `src/hyper/auth-jwt/` (configurable in `hyper.config.json`). See [hyperjs.ai](https://hyperjs.ai) for the full registry.

## Usage

```ts
import { Hyper, ok } from "@hyper/core"
import { authJwt } from "@hyper/auth-jwt"

export default new Hyper()
  .use(authJwt({ secret: process.env.JWT_SECRET! }))
  .get("/me", ({ ctx }) => ok({ user: ctx.user }))
  .listen(3000)
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/auth-jwt](https://hyperjs.ai/docs/packages/auth-jwt)**.

## License

MIT
