import { effectProvide } from "@hyper/effect"
import { AuthService, CurrentUser } from "./services.ts"

/**
 * Zero-generic request-scoped service middleware: verifies the Bearer token
 * via `AuthService` and provides `CurrentUser` to downstream routes inside the
 * same fiber. Both `AuthService` (required) and `Unauthorized` (error) are
 * inferred automatically.
 */
export const requireAuth = effectProvide(CurrentUser, function* ({ req }) {
  const auth = yield* AuthService
  return yield* auth.verify(req.headers.get("authorization"))
})
