/**
 * @hyper/env — type-safe environment variables and secrets for Bun.
 *
 * - Works standalone (`import { env } from "./env"`) or inside Hyper via `hyperEnv(env)`.
 * - Zero dependencies: built-in `e.*` Standard Schema builders + full interop with Valibot, Zod, and ArkType.
 * - First-class `secret()` wrapper: auto-redacts in `console.log(env)`, `Bun.inspect(env)`,
 *   `JSON.stringify(env)`, validation errors, and `@hyper/log`.
 * - Bun-native hosting presets (`fly()`, `railway()`, `render()`, `vercel()`) and integration presets.
 */

export {
  createEnv,
  createEnvAsync,
  defineEnvSchema,
  EnvValidationError,
  getEnvSecrets,
  hyperEnv,
  toEnvExample,
} from "./create-env.ts"
export type {
  CreateEnvOptions,
  CreateEnvResult,
  DefineEnvSchemaOptions,
  EnvSchemaDefinition,
  EnvValidationIssue,
} from "./create-env.ts"
export {
  clerkEnv,
  defineEnvPreset,
  fly,
  neonAuthEnv,
  nodeEnv,
  railway,
  render,
  sentryEnv,
  stripeEnv,
  supabaseEnv,
  upstashEnv,
  vercel,
} from "./presets.ts"
export type {
  ClerkEnvShape,
  EnvPreset,
  EnvSchemaShape,
  FlyEnvShape,
  NeonAuthEnvShape,
  NodeEnvShape,
  RailwayEnvShape,
  RenderEnvShape,
  SentryEnvShape,
  StripeEnvShape,
  SupabaseEnvShape,
  UpstashEnvShape,
  VercelEnvShape,
} from "./presets.ts"
export { e, ENV_FIELD_META, getFieldMeta, secret } from "./schemas.ts"
export type {
  BaseOptions,
  BindingOptions,
  CsvOptions,
  DurationOptions,
  EnvBuilders,
  EnvFieldMeta,
  EnvSchema,
  InferSchemaOutput,
  JsonOptions,
  NumberOptions,
  PortOptions,
  SecretOptions,
  StandardSchemaIssue,
  StandardSchemaResult,
  StandardSchemaV1,
  StringOptions,
  UrlOptions,
} from "./schemas.ts"
