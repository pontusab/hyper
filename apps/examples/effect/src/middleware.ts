import { effectMiddleware } from "@hyper/effect"
import { Effect } from "effect"
import { AuthService, CurrentUser } from "./services.ts"

/**
 * Single-fiber Effect middleware: verifies the Bearer token via `AuthService`
 * and injects `CurrentUser` directly into downstream Effect route handlers.
 */
export const requireAuth = effectMiddleware<AuthService, CurrentUser>(({ req, next }) =>
  Effect.gen(function* () {
    const auth = yield* AuthService
    const user = yield* auth.verify(req.headers.get("authorization"))
    return yield* next().pipe(Effect.provideService(CurrentUser, user))
  }),
)
