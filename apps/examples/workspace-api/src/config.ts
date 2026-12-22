import * as v from "valibot"

const DEV_JWT_SECRET = "hyper-workspace-dev-secret-change-me-in-production-32b"

const PositiveInt = v.pipe(v.unknown(), v.toNumber(), v.integer(), v.minValue(1))

const ConfigSchema = v.object({
  port: v.optional(v.pipe(PositiveInt, v.maxValue(65535)), 3000),
  nodeEnv: v.optional(v.picklist(["development", "test", "production"]), "development"),
  jwtSecret: v.optional(v.pipe(v.string(), v.minLength(32)), DEV_JWT_SECRET),
  jwtIssuer: v.optional(v.pipe(v.string(), v.minLength(1)), "hyper-workspace-api"),
  jwtTtlSec: v.optional(PositiveInt, 3600),
  corsOrigins: v.optional(
    v.pipe(
      v.string(),
      v.transform((raw) =>
        raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ),
    "http://localhost:3000,http://localhost:3001",
  ),
  authRateLimit: v.optional(PositiveInt, 20),
})

export type AppConfigValues = v.InferOutput<typeof ConfigSchema>

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<AppConfigValues> = {},
): AppConfigValues {
  const parsed = v.parse(ConfigSchema, {
    port: env.PORT,
    nodeEnv: env.NODE_ENV,
    jwtSecret: env.JWT_SECRET,
    jwtIssuer: env.JWT_ISSUER,
    jwtTtlSec: env.JWT_TTL_SEC,
    corsOrigins: env.CORS_ORIGINS,
    authRateLimit: env.AUTH_RATE_LIMIT,
  })
  return { ...parsed, ...overrides }
}
