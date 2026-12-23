# @hyper/supabase

Verify [Supabase](https://supabase.com) JWTs on `ctx.auth` using `supabase.auth.getClaims()` and handle signed Supabase Database Webhooks or Auth Hooks.

## Install

```bash
hyper add supabase
```

## Usage

```ts
import { Hyper } from "@hyper/core"
import { requireSession, supabaseAuth, supabaseWebhook } from "@hyper/supabase"
import { createClient } from "@supabase/supabase-js"

const supabase = createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_PUBLISHABLE_KEY!, {
  auth: { persistSession: false, autoRefreshToken: false },
})

export default new Hyper()
  .use(supabaseAuth(supabase))
  .use(
    supabaseWebhook({
      secret: process.env.SUPABASE_WEBHOOK_SECRET!,
      on: {
        INSERT(event) {
          console.log(event.table, event.record)
        },
      },
    }),
  )
  .use(requireSession())
  .get("/me", async ({ ctx }) => {
    const { userId, email, role } = await ctx.auth.require()
    return { userId, email, role }
  })
```
