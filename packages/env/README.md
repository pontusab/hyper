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
  .get("/health", () => ok({ ok: true, region: env.FLY_REGION ?? "local" }))
```
