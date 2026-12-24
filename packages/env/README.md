# @hyper/env

Type-safe environment variables and secrets for Bun.

- **Zero dependencies** — built-in `e.*` Standard Schema v1 builders (`string`, `port`, `bool`, `int`, `number`, `url`, `enum`, `csv`, `json`, `duration`), or mix freely with Valibot, Zod, and ArkType.
- **First-class `secret()`** — refuses empty/short secrets at boot, masks values in `console.log(env)`, `Bun.inspect(env)`, and `JSON.stringify(env)`, strips secret values from error messages, and feeds `SECRET_PATHS` directly to `@hyper/log`.
- **Bun-native hosting presets** — `fly()`, `railway()`, `render()`, `vercel()`, `nodeEnv()`, plus first-party presets (`stripeEnv()`, `upstashEnv()`, `sentryEnv()`, `supabaseEnv()`, `clerkEnv()`, `neonAuthEnv()`).
- **`.env.example` generation** — `toEnvExample(env)` emits documented templates without ever leaking live values.

## Install

```bash
hyper add env
```

## Usage

```ts
import { createEnv, e, fly, hyperEnv, secret } from "@hyper/env"
import { Hyper, ok } from "@hyper/core"
import { log } from "@hyper/log"

export const env = createEnv({
  extends: [fly()],
  server: {
    PORT: e.port({ default: 3000 }),
    DEBUG: e.bool({ default: false }),
    DATABASE_URL: secret(e.url({ protocols: ["postgres", "postgresql"] })),
    JWT_SECRET: secret(e.string({ minLength: 32 })),
    ALLOWED_ORIGINS: e.csv({ default: [] }),
  },
})

export default new Hyper()
  .env(hyperEnv(env))
  .use(log())
  .get("/health", ({ ctx }) => ok({ ok: true, region: ctx.env.FLY_REGION ?? "local" }))
```

On Cloudflare Workers, declare a lazy schema with `defineEnvSchema()` and attach it with the same `.env()` call:

```ts
import { Hyper } from "@hyper/core"
import { cloudflare } from "@hyper/core/cloudflare"
import { defineEnvSchema, e, secret } from "@hyper/env"

const env = defineEnvSchema({
  server: {
    STAGE: e.string(),
    API_SECRET: secret(e.string({ minLength: 32 })),
    KV: e.binding<{ get(key: string): Promise<string | null> }>(),
  },
})

export default cloudflare.serve(
  new Hyper().env(env).get("/stage", ({ ctx }) => ({ stage: ctx.env.STAGE })),
)
```
