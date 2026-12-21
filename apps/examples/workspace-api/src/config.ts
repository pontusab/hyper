import { z } from "zod"

const DEV_JWT_SECRET = "hyper-workspace-dev-secret-change-me-in-production-32b"

const ConfigSchema = z.object({
  port: z.coerce.number().int().min(1).max(65535).default(3000),
  nodeEnv: z.enum(["development", "test", "production"]).default("development"),
  jwtSecret: z.string().min(32).default(DEV_JWT_SECRET),
  jwtIssuer: z.string().min(1).default("hyper-workspace-api"),
  jwtTtlSec: z.coerce.number().int().positive().default(3600),
  corsOrigins: z
    .string()
    .default("http://localhost:3000,http://localhost:3001")
    .transform((raw) =>
      raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  authRateLimit: z.coerce.number().int().positive().default(20),
})

export type AppConfigValues = z.infer<typeof ConfigSchema>

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  overrides: Partial<AppConfigValues> = {},
): AppConfigValues {
  const parsed = ConfigSchema.parse({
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
