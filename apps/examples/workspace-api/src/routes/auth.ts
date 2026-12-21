import { Hyper, type Middleware, created, ok } from "@hyper/core"
import "../context.ts"
import { toPublicUser } from "../db/schema.ts"
import { emailInUseError, invalidCredentialsError } from "../errors.ts"
import { getAuthUser, signAccessToken } from "../middleware/auth.ts"
import { LoginBody, RegisterBody } from "../schemas/auth.ts"
import { ErrorEnvelopeSchema } from "../schemas/common.ts"

/**
 * `/api/v1/auth` routes — registration, login, and current-user profile.
 *
 * `authEndpoint: true` opts `/register` and `/login` into `@hyper/rate-limit`'s
 * `authRateLimitPlugin` automatically without duplicating middleware per route.
 */
export function createAuthRoutes(requireAuth: Middleware) {
  return new Hyper()
    .post(
      "/register",
      {
        body: RegisterBody,
        throws: { 409: ErrorEnvelopeSchema },
        meta: {
          name: "auth.register",
          summary: "Register a new workspace member",
          tags: ["Auth"],
          authEndpoint: true,
        },
      },
      async ({ body, ctx }) => {
        if (ctx.store.findUserByEmail(body.email)) {
          throw emailInUseError(body.email)
        }
        const user =
          (await ctx.timing?.measure(
            "auth.hash",
            () =>
              ctx.store.createUser({
                email: body.email,
                name: body.name,
                password: body.password,
              }),
            "Argon2id password hash",
          )) ??
          (await ctx.store.createUser({
            email: body.email,
            name: body.name,
            password: body.password,
          }))

        const accessToken = signAccessToken(
          { sub: user.id, email: user.email, role: user.role },
          ctx.config,
        )
        return created({
          user: toPublicUser(user),
          accessToken,
          tokenType: "Bearer" as const,
          expiresIn: ctx.config.jwtTtlSec,
        })
      },
    )
    .post(
      "/login",
      {
        body: LoginBody,
        throws: { 401: ErrorEnvelopeSchema },
        meta: {
          name: "auth.login",
          summary: "Authenticate with email and password",
          tags: ["Auth"],
          authEndpoint: true,
        },
      },
      async ({ body, ctx }) => {
        const user = ctx.store.findUserByEmail(body.email)
        if (!user) throw invalidCredentialsError()

        const valid = await ctx.store.verifyUserPassword(user, body.password)
        if (!valid) throw invalidCredentialsError()

        const accessToken = signAccessToken(
          { sub: user.id, email: user.email, role: user.role },
          ctx.config,
        )
        return ok({
          user: toPublicUser(user),
          accessToken,
          tokenType: "Bearer" as const,
          expiresIn: ctx.config.jwtTtlSec,
        })
      },
    )
    .get(
      "/me",
      {
        use: [requireAuth],
        meta: {
          name: "auth.me",
          summary: "Get the currently authenticated user",
          tags: ["Auth"],
        },
      },
      ({ ctx }) => ok({ user: getAuthUser(ctx) }),
    )
}
