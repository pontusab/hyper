/**
 * Reusable environment presets for Bun-native hosting platforms and first-party
 * Hyper integrations. Compose them via `createEnv({ extends: [...] })`.
 */

import { type EnvSchema, type StandardSchemaV1, e, secret } from "./schemas.ts"

export type EnvSchemaShape = Readonly<Record<string, StandardSchemaV1>>

export interface EnvPreset<S extends EnvSchemaShape = EnvSchemaShape> {
  readonly name: string
  readonly server: S
}

/** Define a reusable preset for `createEnv({ extends: [...] })`. */
export function defineEnvPreset<const S extends EnvSchemaShape>(
  name: string,
  server: S,
): EnvPreset<S> {
  return { name, server }
}

export type NodeEnvShape = {
  readonly NODE_ENV: EnvSchema<"development" | "production" | "test">
}

/** Standard `NODE_ENV` variable (`development` | `production` | `test`). */
export function nodeEnv(): EnvPreset<NodeEnvShape> {
  return defineEnvPreset("nodeEnv", {
    NODE_ENV: e.enum(["development", "production", "test"], {
      default: "development",
      description: "Runtime environment mode",
    }),
  })
}

export type FlyEnvShape = {
  readonly FLY_APP_NAME: EnvSchema<string | undefined>
  readonly FLY_REGION: EnvSchema<string | undefined>
  readonly FLY_MACHINE_ID: EnvSchema<string | undefined>
  readonly FLY_ALLOC_ID: EnvSchema<string | undefined>
  readonly FLY_PUBLIC_IP: EnvSchema<string | undefined>
  readonly FLY_IMAGE_REF: EnvSchema<string | undefined>
}

/**
 * Fly.io Bun container hosting preset (`oven/bun:1.5-alpine`).
 * All platform variables are optional locally so dev boots cleanly.
 */
export function fly(): EnvPreset<FlyEnvShape> {
  return defineEnvPreset("fly", {
    FLY_APP_NAME: e.string({ optional: true, description: "Fly.io application name" }),
    FLY_REGION: e.string({ optional: true, description: "Fly.io 3-letter region code" }),
    FLY_MACHINE_ID: e.string({ optional: true, description: "Fly.io Machine ID" }),
    FLY_ALLOC_ID: e.string({ optional: true, description: "Fly.io allocation ID" }),
    FLY_PUBLIC_IP: e.string({ optional: true, description: "Fly.io public IP address" }),
    FLY_IMAGE_REF: e.string({ optional: true, description: "Deployed container image reference" }),
  })
}

export type RailwayEnvShape = {
  readonly RAILWAY_ENVIRONMENT: EnvSchema<string | undefined>
  readonly RAILWAY_ENVIRONMENT_NAME: EnvSchema<string | undefined>
  readonly RAILWAY_SERVICE_NAME: EnvSchema<string | undefined>
  readonly RAILWAY_PROJECT_ID: EnvSchema<string | undefined>
  readonly RAILWAY_PUBLIC_DOMAIN: EnvSchema<string | undefined>
  readonly RAILWAY_PRIVATE_DOMAIN: EnvSchema<string | undefined>
  readonly RAILWAY_GIT_COMMIT_SHA: EnvSchema<string | undefined>
}

/**
 * Railway Bun hosting preset (Railpack auto-detects `bun.lock`).
 * All platform variables are optional locally so dev boots cleanly.
 */
export function railway(): EnvPreset<RailwayEnvShape> {
  return defineEnvPreset("railway", {
    RAILWAY_ENVIRONMENT: e.string({ optional: true, description: "Railway environment ID" }),
    RAILWAY_ENVIRONMENT_NAME: e.string({ optional: true, description: "Railway environment name" }),
    RAILWAY_SERVICE_NAME: e.string({ optional: true, description: "Railway service name" }),
    RAILWAY_PROJECT_ID: e.string({ optional: true, description: "Railway project ID" }),
    RAILWAY_PUBLIC_DOMAIN: e.string({ optional: true, description: "Railway public domain" }),
    RAILWAY_PRIVATE_DOMAIN: e.string({
      optional: true,
      description: "Railway private network domain",
    }),
    RAILWAY_GIT_COMMIT_SHA: e.string({
      optional: true,
      description: "Git commit SHA deployed on Railway",
    }),
  })
}

export type RenderEnvShape = {
  readonly RENDER: EnvSchema<boolean | undefined>
  readonly RENDER_EXTERNAL_URL: EnvSchema<string | undefined>
  readonly RENDER_EXTERNAL_HOSTNAME: EnvSchema<string | undefined>
  readonly RENDER_SERVICE_ID: EnvSchema<string | undefined>
  readonly RENDER_SERVICE_NAME: EnvSchema<string | undefined>
  readonly RENDER_GIT_COMMIT: EnvSchema<string | undefined>
  readonly RENDER_INSTANCE_ID: EnvSchema<string | undefined>
}

/**
 * Render native Bun 1.5 hosting preset.
 * All platform variables are optional locally so dev boots cleanly.
 */
export function render(): EnvPreset<RenderEnvShape> {
  return defineEnvPreset("render", {
    RENDER: e.bool({ optional: true, description: "True when running on Render" }),
    RENDER_EXTERNAL_URL: e.url({
      optional: true,
      description: "Public HTTPS URL of the Render service",
    }),
    RENDER_EXTERNAL_HOSTNAME: e.string({
      optional: true,
      description: "Public hostname on Render",
    }),
    RENDER_SERVICE_ID: e.string({ optional: true, description: "Render service ID" }),
    RENDER_SERVICE_NAME: e.string({ optional: true, description: "Render service name" }),
    RENDER_GIT_COMMIT: e.string({
      optional: true,
      description: "Git commit SHA deployed on Render",
    }),
    RENDER_INSTANCE_ID: e.string({ optional: true, description: "Render instance identifier" }),
  })
}

export type VercelEnvShape = {
  readonly VERCEL: EnvSchema<boolean | undefined>
  readonly VERCEL_ENV: EnvSchema<"production" | "preview" | "development" | undefined>
  readonly VERCEL_URL: EnvSchema<string | undefined>
  readonly VERCEL_PROJECT_PRODUCTION_URL: EnvSchema<string | undefined>
  readonly VERCEL_REGION: EnvSchema<string | undefined>
  readonly VERCEL_GIT_COMMIT_SHA: EnvSchema<string | undefined>
  readonly VERCEL_GIT_COMMIT_REF: EnvSchema<string | undefined>
}

/**
 * Vercel Functions Bun runtime preset (`"bunVersion"` in `vercel.json`).
 * All platform variables are optional locally so dev boots cleanly.
 */
export function vercel(): EnvPreset<VercelEnvShape> {
  return defineEnvPreset("vercel", {
    VERCEL: e.bool({ optional: true, description: "True when running on Vercel" }),
    VERCEL_ENV: e.enum(["production", "preview", "development"], {
      optional: true,
      description: "Vercel deployment environment",
    }),
    VERCEL_URL: e.string({ optional: true, description: "Deployment URL hostname on Vercel" }),
    VERCEL_PROJECT_PRODUCTION_URL: e.string({
      optional: true,
      description: "Production domain assigned to the Vercel project",
    }),
    VERCEL_REGION: e.string({ optional: true, description: "Vercel Function execution region" }),
    VERCEL_GIT_COMMIT_SHA: e.string({
      optional: true,
      description: "Git commit SHA deployed on Vercel",
    }),
    VERCEL_GIT_COMMIT_REF: e.string({
      optional: true,
      description: "Git branch deployed on Vercel",
    }),
  })
}

export type StripeEnvShape = {
  readonly STRIPE_SECRET_KEY: EnvSchema<string>
  readonly STRIPE_WEBHOOK_SECRET: EnvSchema<string>
}

/** First-party preset for `@hyper/stripe`. */
export function stripeEnv(): EnvPreset<StripeEnvShape> {
  return defineEnvPreset("stripe", {
    STRIPE_SECRET_KEY: secret(e.string({ minLength: 10 }), {
      description: "Stripe secret API key (sk_live_… or sk_test_…)",
      example: "sk_test_...",
    }),
    STRIPE_WEBHOOK_SECRET: secret(e.string({ minLength: 10 }), {
      description: "Stripe webhook signing secret (whsec_…)",
      example: "whsec_...",
    }),
  })
}

export type UpstashEnvShape = {
  readonly UPSTASH_REDIS_REST_URL: EnvSchema<string>
  readonly UPSTASH_REDIS_REST_TOKEN: EnvSchema<string>
}

/** First-party preset for `@hyper/upstash`. */
export function upstashEnv(): EnvPreset<UpstashEnvShape> {
  return defineEnvPreset("upstash", {
    UPSTASH_REDIS_REST_URL: e.url({
      protocols: ["https"],
      description: "Upstash Redis REST URL",
      example: "https://your-db.upstash.io",
    }),
    UPSTASH_REDIS_REST_TOKEN: secret(e.string({ minLength: 10 }), {
      description: "Upstash Redis REST bearer token",
    }),
  })
}

export type SentryEnvShape = {
  readonly SENTRY_DSN: EnvSchema<string | undefined>
  readonly SENTRY_ENVIRONMENT: EnvSchema<string | undefined>
  readonly SENTRY_RELEASE: EnvSchema<string | undefined>
}

/** First-party preset for `@hyper/sentry`. */
export function sentryEnv(): EnvPreset<SentryEnvShape> {
  return defineEnvPreset("sentry", {
    SENTRY_DSN: e.url({
      protocols: ["https"],
      optional: true,
      description: "Sentry Data Source Name (DSN)",
      example: "https://key@o0.ingest.sentry.io/0",
    }),
    SENTRY_ENVIRONMENT: e.string({ optional: true, description: "Sentry environment name" }),
    SENTRY_RELEASE: e.string({ optional: true, description: "Sentry release identifier" }),
  })
}

export type SupabaseEnvShape = {
  readonly SUPABASE_URL: EnvSchema<string>
  readonly SUPABASE_JWT_SECRET: EnvSchema<string>
}

/** First-party preset for `@hyper/supabase`. */
export function supabaseEnv(): EnvPreset<SupabaseEnvShape> {
  return defineEnvPreset("supabase", {
    SUPABASE_URL: e.url({
      protocols: ["https", "http"],
      description: "Supabase project URL",
      example: "https://your-project.supabase.co",
    }),
    SUPABASE_JWT_SECRET: secret(e.string({ minLength: 16 }), {
      description: "Supabase JWT signing secret",
    }),
  })
}

export type NeonAuthEnvShape = {
  readonly NEON_AUTH_BASE_URL: EnvSchema<string>
  readonly NEON_AUTH_JWKS_URL: EnvSchema<string | undefined>
}

/**
 * First-party preset for `@hyper/neon`. `neon env pull` writes both variables for the
 * branch. They're public URLs, so neither is a secret.
 */
export function neonAuthEnv(): EnvPreset<NeonAuthEnvShape> {
  return defineEnvPreset("neonAuth", {
    NEON_AUTH_BASE_URL: e.url({
      protocols: ["https"],
      description: "Neon Managed Better Auth base URL",
      example: "https://ep-example-123456.neonauth.us-east-2.aws.neon.tech/neondb/auth",
    }),
    NEON_AUTH_JWKS_URL: e.url({
      protocols: ["https"],
      optional: true,
      description:
        "Neon Managed Better Auth JWKS URL (defaults to <base URL>/.well-known/jwks.json)",
      example:
        "https://ep-example-123456.neonauth.us-east-2.aws.neon.tech/neondb/auth/.well-known/jwks.json",
    }),
  })
}

export type ClerkEnvShape = {
  readonly CLERK_SECRET_KEY: EnvSchema<string>
  readonly CLERK_PUBLISHABLE_KEY: EnvSchema<string | undefined>
}

/** First-party preset for `@hyper/clerk`. */
export function clerkEnv(): EnvPreset<ClerkEnvShape> {
  return defineEnvPreset("clerk", {
    CLERK_SECRET_KEY: secret(e.string({ minLength: 10 }), {
      description: "Clerk secret key (sk_live_… or sk_test_…)",
      example: "sk_test_...",
    }),
    CLERK_PUBLISHABLE_KEY: e.string({
      optional: true,
      description: "Clerk publishable key (pk_live_… or pk_test_…)",
      example: "pk_test_...",
    }),
  })
}
