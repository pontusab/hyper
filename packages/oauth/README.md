# @hyper/oauth

Zero-dependency OAuth 2.1 and OpenID Connect sign-in for Hyper.

- Enforces PKCE (`S256`), signed `HttpOnly` transaction cookies, constant-time `state`/`nonce` checks, and OIDC JWKS ID-token verification.
- Automatically rotates the session ID (`ctx.session.regenerate()`) on login to prevent session fixation.
- Wires the signed-in user onto `ctx.auth` so `ctx.auth.require()` and `requireSession()` work identically to `@hyper/better-auth`, `@hyper/clerk`, `@hyper/supabase`, and `@hyper/workos`.

## Install

```bash
bunx hyper add oauth
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { github, google, oauth, requireSession } from "@hyper/oauth"
import { session } from "@hyper/session"

const auth = oauth({
  providers: [
    google({
      clientId: process.env.GOOGLE_CLIENT_ID!,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    }),
    github({
      clientId: process.env.GITHUB_CLIENT_ID!,
      clientSecret: process.env.GITHUB_CLIENT_SECRET!,
    }),
  ],
  redirectBase: process.env.APP_URL!,
  cookieSecret: process.env.SESSION_SECRET!,
  onSignIn: async ({ provider, profile }) => ({
    id: `${provider}:${profile.sub}`,
    email: profile.email,
    name: profile.name,
  }),
})

export default new Hyper()
  .use(session({ secret: process.env.SESSION_SECRET! }))
  .use(auth)
  .get("/me", { use: [requireSession()] }, async ({ ctx }) => ({
    user: await ctx.auth.require(),
  }))
```

## Docs

Full guide and API reference: **[hyperjs.ai/docs/packages/oauth](https://hyperjs.ai/docs/packages/oauth)**.

## License

MIT
