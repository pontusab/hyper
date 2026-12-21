import { effectProvide } from "@hyper/effect"
import { AuthService, CurrentUser } from "./services.ts"

export const requireAuth = effectProvide(CurrentUser, function* ({ req }) {
  const auth = yield* AuthService
  return yield* auth.verify(req.headers.get("authorization"))
})
