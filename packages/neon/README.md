# @hyper/neon

Verify [Neon](https://neon.com) Managed Better Auth tokens and put the session on `ctx.auth`. Tokens are checked against the branch's JWKS, so your API holds no auth secret.

## Install

```bash
hyper add neon
```

`neon env pull` writes `NEON_AUTH_BASE_URL` and `NEON_AUTH_JWKS_URL` for a branch with Managed Better Auth enabled.

## Usage

```ts
import { Hyper } from "@hyper/core"
import { neonAuth, requireSession } from "@hyper/neon"

const auth = neonAuth({
  baseUrl: process.env.NEON_AUTH_BASE_URL!,
  jwksUrl: process.env.NEON_AUTH_JWKS_URL,
})

export default new Hyper()
  .use(auth)
  .use(requireSession())
  .get("/me", async ({ ctx }) => {
    const { userId, email, organization } = await ctx.auth.require()
    return { userId, email, organization }
  })
```

Send the token from `authClient.getSession()` (`data.session.token`) as `Authorization: Bearer <token>`.
