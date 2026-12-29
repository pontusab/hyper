import { describe, expect, test } from "bun:test"
import { Hyper, getSecretPaths, ok, testApp, useEnv } from "@hyper/core"
import { cloudflare } from "@hyper/core/cloudflare"
import { log } from "@hyper/log"
import * as v from "valibot"
import {
  EnvValidationError,
  clerkEnv,
  createEnv,
  createEnvAsync,
  defineEnvPreset,
  defineEnvSchema,
  e,
  fly,
  getEnvSecrets,
  hyperEnv,
  neonAuthEnv,
  nodeEnv,
  railway,
  render,
  secret,
  sentryEnv,
  stripeEnv,
  supabaseEnv,
  toEnvExample,
  upstashEnv,
  vercel,
} from "../index.ts"

describe("@hyper/env builders (e.*)", () => {
  test("parses strings, ints, numbers, ports, urls, enums, csv, durations, and json", () => {
    const env = createEnv({
      source: {
        APP_NAME: "  hyper-api  ",
        PORT: "8080",
        WORKERS: "4",
        SAMPLE_RATE: "0.25",
        DEBUG: "yes",
        STRICT_TLS: "0",
        API_URL: "https://api.example.com",
        LOG_LEVEL: "info",
        CORS_ORIGINS: "https://a.com, https://b.com , ",
        REQUEST_TIMEOUT: "30s",
        FEATURE_FLAGS: '{"beta":true,"maxRetries":3}',
      },
      server: {
        APP_NAME: e.string({ trim: true, minLength: 3 }),
        PORT: e.port(),
        WORKERS: e.int({ min: 1, max: 64 }),
        SAMPLE_RATE: e.number({ min: 0, max: 1 }),
        DEBUG: e.bool(),
        STRICT_TLS: e.bool(),
        API_URL: e.url({ protocols: ["https"] }),
        LOG_LEVEL: e.enum(["debug", "info", "warn", "error"]),
        CORS_ORIGINS: e.csv({ minItems: 1 }),
        REQUEST_TIMEOUT: e.duration({ minMs: 1_000, maxMs: 60_000 }),
        FEATURE_FLAGS: e.json<{ beta: boolean; maxRetries: number }>(),
        OPTIONAL_TAG: e.string({ optional: true }),
        DEFAULT_HOST: e.string({ default: "0.0.0.0" }),
      },
    })

    expect(env.APP_NAME).toBe("hyper-api")
    expect(env.PORT).toBe(8080)
    expect(env.WORKERS).toBe(4)
    expect(env.SAMPLE_RATE).toBe(0.25)
    expect(env.DEBUG).toBe(true)
    expect(env.STRICT_TLS).toBe(false)
    expect(env.API_URL).toBe("https://api.example.com")
    expect(env.LOG_LEVEL).toBe("info")
    expect(env.CORS_ORIGINS).toEqual(["https://a.com", "https://b.com"])
    expect(env.REQUEST_TIMEOUT).toBe(30_000)
    expect(env.FEATURE_FLAGS).toEqual({ beta: true, maxRetries: 3 })
    expect(env.OPTIONAL_TAG).toBeUndefined()
    expect(env.DEFAULT_HOST).toBe("0.0.0.0")
  })

  test("strictly parses booleans and rejects ambiguous strings", () => {
    for (const truthy of ["true", "TRUE", "1", "yes", "on"]) {
      const env = createEnv({ source: { FLAG: truthy }, server: { FLAG: e.bool() } })
      expect(env.FLAG).toBe(true)
    }
    for (const falsy of ["false", "FALSE", "0", "no", "off"]) {
      const env = createEnv({ source: { FLAG: falsy }, server: { FLAG: e.bool() } })
      expect(env.FLAG).toBe(false)
    }
    expect(() => createEnv({ source: { FLAG: "maybe" }, server: { FLAG: e.bool() } })).toThrow(
      EnvValidationError,
    )
  })

  test("validates port boundaries and URL protocol allowlists", () => {
    expect(() => createEnv({ source: { PORT: "0" }, server: { PORT: e.port() } })).toThrow(
      EnvValidationError,
    )
    expect(() => createEnv({ source: { PORT: "70000" }, server: { PORT: e.port() } })).toThrow(
      EnvValidationError,
    )
    const zeroPort = createEnv({
      source: { PORT: "0" },
      server: { PORT: e.port({ allowZero: true }) },
    })
    expect(zeroPort.PORT).toBe(0)

    expect(() =>
      createEnv({
        source: { DB: "http://localhost:5432" },
        server: { DB: e.url({ protocols: ["postgres", "postgresql"] }) },
      }),
    ).toThrow(EnvValidationError)
  })

  test("treats empty strings as undefined by default, allowing defaults or failing required checks", () => {
    const withDefault = createEnv({
      source: { HOST: "" },
      server: { HOST: e.string({ default: "127.0.0.1" }) },
    })
    expect(withDefault.HOST).toBe("127.0.0.1")

    expect(() => createEnv({ source: { API_KEY: "" }, server: { API_KEY: e.string() } })).toThrow(
      EnvValidationError,
    )

    const keepEmpty = createEnv({
      source: { PREFIX: "" },
      emptyStringAsUndefined: false,
      server: { PREFIX: e.string() },
    })
    expect(keepEmpty.PREFIX).toBe("")
  })

  test("bounds JSON depth and size to prevent DoS at startup", () => {
    const deep = "[".repeat(40) + "0" + "]".repeat(40)
    expect(() =>
      createEnv({
        source: { CFG: deep },
        server: { CFG: e.json({ maxDepth: 16 }) },
      }),
    ).toThrow(EnvValidationError)

    const huge = JSON.stringify({ payload: "x".repeat(500) })
    expect(() =>
      createEnv({
        source: { CFG: huge },
        server: { CFG: e.json({ maxBytes: 128 }) },
      }),
    ).toThrow(EnvValidationError)
  })

  test("aggregates all validation failures into one EnvValidationError", () => {
    let caught: unknown
    try {
      createEnv({
        source: { PORT: "abc", LEVEL: "verbose" },
        server: {
          PORT: e.port(),
          LEVEL: e.enum(["info", "error"]),
          REQUIRED_URL: e.url(),
        },
      })
    } catch (err) {
      caught = err
    }
    expect(caught).toBeInstanceOf(EnvValidationError)
    const err = caught as EnvValidationError
    expect(err.issues.map((i) => i.key)).toEqual(["PORT", "LEVEL", "REQUIRED_URL"])
    expect(err.why).toContain("3 environment variable(s)")
    expect(err.fix).toContain("REQUIRED_URL")
  })
})

describe("@hyper/env security & secrets", () => {
  test("refuses empty, whitespace-only, and short secrets at boot", () => {
    expect(() =>
      createEnv({
        source: { JWT_SECRET: "   " },
        server: { JWT_SECRET: secret(e.string(), { minLength: 32 }) },
      }),
    ).toThrow(EnvValidationError)

    expect(() =>
      createEnv({
        source: { JWT_SECRET: "too-short" },
        server: { JWT_SECRET: secret(e.string(), { minLength: 32 }) },
      }),
    ).toThrow(EnvValidationError)
  })

  test("masks secrets in JSON.stringify(), Bun.inspect(), and validation error messages", () => {
    const rawSecret = "sk_live_super_secret_token_9876543210"
    const env = createEnv({
      source: {
        PORT: "3000",
        API_SECRET: rawSecret,
      },
      server: {
        PORT: e.port(),
        API_SECRET: secret(e.string({ minLength: 16 })),
      },
    })

    // Direct property access returns the real secret.
    expect(env.API_SECRET).toBe(rawSecret)
    expect(getEnvSecrets(env)).toEqual(["API_SECRET"])
    expect(getSecretPaths(env)).toEqual(["API_SECRET"])

    // JSON.stringify & Bun.inspect never leak secret values.
    const serialized = JSON.stringify(env)
    expect(serialized).toContain('"[REDACTED]"')
    expect(serialized).not.toContain(rawSecret)

    const inspected = Bun.inspect(env)
    expect(inspected).toContain("[REDACTED]")
    expect(inspected).not.toContain(rawSecret)

    // Third-party schema error echoing the secret value is redacted before throwing.
    const leakedToken = "whsec_leaked_value_should_never_appear"
    const echoingSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate(val: unknown) {
          return { issues: [{ message: `Invalid format: Received "${String(val)}"` }] }
        },
      },
    }
    let errMsg = ""
    try {
      createEnv({
        source: { WEBHOOK_SECRET: leakedToken },
        server: { WEBHOOK_SECRET: secret(echoingSchema) },
      })
    } catch (err) {
      errMsg = (err as Error).message
    }
    expect(errMsg).toContain("WEBHOOK_SECRET")
    expect(errMsg).toContain("[redacted]")
    expect(errMsg).not.toContain(leakedToken)
  })

  test("bridges directly to @hyper/core + @hyper/log so secrets redact in structured logs", async () => {
    const secretVal = "sk_live_log_redaction_check_1234567890"
    const env = createEnv({
      source: {
        PORT: "3000",
        STRIPE_SECRET_KEY: secretVal,
      },
      server: {
        PORT: e.port(),
        STRIPE_SECRET_KEY: secret(e.string({ minLength: 16 })),
      },
    })

    const lines: string[] = []
    const app = new Hyper()
      .env(hyperEnv(env))
      .use(
        log({
          drains: [{ write: (event) => lines.push(JSON.stringify(event)) }],
        }),
      )
      .get("/ping", ({ ctx }) => {
        ctx.log?.info("boot", { STRIPE_SECRET_KEY: env.STRIPE_SECRET_KEY, port: env.PORT })
        return ok({ ok: true })
      })

    const res = await app.fetch(new Request("http://localhost/ping"))
    expect(res.status).toBe(200)
    const combined = lines.join("\n")
    expect(combined).not.toContain(secretVal)
    expect(combined).toContain("[REDACTED]")
  })

  test("freezes env proxy, rejects mutations, blocks undeclared reads, and guards client/server boundary", () => {
    const env = createEnv({
      source: {
        PORT: "3000",
        PUBLIC_APP_URL: "https://hyper.dev",
      },
      clientPrefix: "PUBLIC_",
      server: {
        PORT: e.port(),
      },
      client: {
        PUBLIC_APP_URL: e.url(),
      },
    })

    expect(() => {
      ;(env as Record<string, unknown>).PORT = 4000
    }).toThrow(TypeError)

    expect(() => {
      delete (env as Record<string, unknown>).PORT
    }).toThrow(TypeError)

    expect(() => (env as Record<string, unknown>).TYPO_VAR).toThrow(/not declared/)

    // Simulated browser runtime blocks reading server keys while allowing client keys.
    const browserEnv = createEnv({
      isServer: false,
      source: {
        PUBLIC_APP_URL: "https://hyper.dev",
      },
      clientPrefix: "PUBLIC_",
      server: {
        DATABASE_URL: secret(e.url()),
      },
      client: {
        PUBLIC_APP_URL: e.url(),
      },
    })
    expect(browserEnv.PUBLIC_APP_URL).toBe("https://hyper.dev")
    expect(() => browserEnv.DATABASE_URL).toThrow(/server-only/)
  })

  test("enforces clientPrefix rules and rejects secret() inside client", () => {
    expect(() =>
      createEnv({
        source: { PUBLIC_A: "1" },
        client: { PUBLIC_A: e.string() },
      }),
    ).toThrow(/clientPrefix/)

    expect(() =>
      createEnv({
        source: { WRONG_NAME: "1" },
        clientPrefix: "PUBLIC_",
        client: { WRONG_NAME: e.string() },
      }),
    ).toThrow(/must start with clientPrefix/)

    expect(() =>
      createEnv({
        source: { PUBLIC_SECRET: "1" },
        clientPrefix: "PUBLIC_",
        server: { PUBLIC_SECRET: e.string() },
      }),
    ).toThrow(/must not start with clientPrefix/)

    expect(() =>
      createEnv({
        source: { PUBLIC_TOKEN: "abc" },
        clientPrefix: "PUBLIC_",
        client: { PUBLIC_TOKEN: secret(e.string()) },
      }),
    ).toThrow(/cannot be marked with secret/)
  })
})

describe("@hyper/env Standard Schema interop, presets, and .env.example", () => {
  test("works with Valibot schemas and createEnvAsync()", async () => {
    const syncEnv = createEnv({
      source: {
        EMAIL: "ops@hyper.dev",
        API_KEY: "super-secret-valibot-key",
      },
      server: {
        EMAIL: v.pipe(v.string(), v.email()),
        API_KEY: secret(v.pipe(v.string(), v.minLength(12))),
      },
    })
    expect(syncEnv.EMAIL).toBe("ops@hyper.dev")
    expect(getEnvSecrets(syncEnv)).toEqual(["API_KEY"])

    const asyncSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "async-test",
        async validate(val: unknown) {
          await Promise.resolve()
          return typeof val === "string"
            ? { value: val.toUpperCase() }
            : { issues: [{ message: "bad" }] }
        },
      },
    }

    expect(() => createEnv({ source: { NAME: "hyper" }, server: { NAME: asyncSchema } })).toThrow(
      /createEnvAsync/,
    )

    const asyncEnv = await createEnvAsync({
      source: { NAME: "hyper" },
      server: { NAME: asyncSchema },
    })
    expect(asyncEnv.NAME).toBe("HYPER")
  })

  test("composes Bun-native hosting presets and integration presets with local overrides", () => {
    const custom = defineEnvPreset("custom", {
      CUSTOM_REGION: e.string({ default: "eu-north-1" }),
    })

    const env = createEnv({
      extends: [
        nodeEnv(),
        fly(),
        railway(),
        render(),
        vercel(),
        stripeEnv(),
        upstashEnv(),
        sentryEnv(),
        supabaseEnv(),
        clerkEnv(),
        neonAuthEnv(),
        custom,
      ],
      source: {
        NODE_ENV: "production",
        FLY_REGION: "arn",
        RENDER: "true",
        VERCEL_ENV: "preview",
        STRIPE_SECRET_KEY: "sk_test_1234567890",
        STRIPE_WEBHOOK_SECRET: "whsec_1234567890",
        UPSTASH_REDIS_REST_URL: "https://db.upstash.io",
        UPSTASH_REDIS_REST_TOKEN: "upstash_token_123456",
        SUPABASE_URL: "https://proj.supabase.co",
        SUPABASE_JWT_SECRET: "supabase_jwt_secret_123456",
        CLERK_SECRET_KEY: "sk_test_clerk_123456",
        NEON_AUTH_BASE_URL: "https://ep-a-1.neonauth.us-east-2.aws.neon.tech/neondb/auth",
      },
      server: {
        PORT: e.port({ default: 3000 }),
      },
    })

    expect(env.NODE_ENV).toBe("production")
    expect(env.FLY_REGION).toBe("arn")
    expect(env.RENDER).toBe(true)
    expect(env.VERCEL_ENV).toBe("preview")
    expect(env.CUSTOM_REGION).toBe("eu-north-1")
    expect(env.PORT).toBe(3000)

    const secrets = getEnvSecrets(env)
    expect(secrets).toContain("STRIPE_SECRET_KEY")
    expect(secrets).toContain("STRIPE_WEBHOOK_SECRET")
    expect(secrets).toContain("UPSTASH_REDIS_REST_TOKEN")
    expect(secrets).toContain("SUPABASE_JWT_SECRET")
    expect(secrets).toContain("CLERK_SECRET_KEY")
    expect(secrets).not.toContain("NEON_AUTH_BASE_URL")
  })

  test("neonAuthEnv() requires an https base URL and validates optional https JWKS URL", () => {
    const base = "https://ep-a-1.neonauth.us-east-2.aws.neon.tech/neondb/auth"
    const jwks = `${base}/.well-known/jwks.json`
    const env = createEnv({ extends: [neonAuthEnv()], source: { NEON_AUTH_BASE_URL: base } })
    expect(env.NEON_AUTH_BASE_URL).toBe(base)
    expect(env.NEON_AUTH_JWKS_URL).toBeUndefined()
    expect(getEnvSecrets(env)).toEqual([])

    const withJwks = createEnv({
      extends: [neonAuthEnv()],
      source: { NEON_AUTH_BASE_URL: base, NEON_AUTH_JWKS_URL: jwks },
    })
    expect(withJwks.NEON_AUTH_JWKS_URL).toBe(jwks)
    expect(getEnvSecrets(withJwks)).toEqual([])

    for (const source of [
      {},
      { NEON_AUTH_BASE_URL: base.replace("https:", "http:") },
      { NEON_AUTH_BASE_URL: base, NEON_AUTH_JWKS_URL: jwks.replace("https:", "http:") },
    ]) {
      expect(() => createEnv({ extends: [neonAuthEnv()], source })).toThrow(EnvValidationError)
    }
  })

  test("generates documented .env.example without leaking real secret values", () => {
    const liveSecret = "sk_live_never_export_me_1234567890"
    const env = createEnv({
      source: {
        PORT: "4000",
        DATABASE_URL: "postgres://user:pass@localhost:5432/app",
        JWT_SECRET: liveSecret,
      },
      server: {
        PORT: e.port({ default: 3000, description: "HTTP listen port" }),
        DATABASE_URL: secret(
          e.url({ protocols: ["postgres", "postgresql"], description: "Primary Postgres URL" }),
        ),
        JWT_SECRET: secret(e.string({ minLength: 32, description: "JWT signing secret" })),
        SENTRY_DSN: e.url({ optional: true, description: "Optional Sentry DSN" }),
      },
    })

    const example = toEnvExample(env)
    expect(example).toContain("# HTTP listen port (optional)")
    expect(example).toContain("PORT=3000")
    expect(example).toContain("# Primary Postgres URL (secret, required)")
    expect(example).toContain("DATABASE_URL=")
    expect(example).toContain("# JWT signing secret (secret, required, min 32 chars)")
    expect(example).toContain("JWT_SECRET=")
    expect(example).not.toContain(liveSecret)
    expect(example).not.toContain("postgres://user:pass")
  })
})

describe("@hyper/env audit regressions", () => {
  test("secret() enforces minLength on trimmed value (rejects whitespace-padded short secrets)", () => {
    expect(() =>
      createEnv({
        source: { JWT_SECRET: "               a" },
        server: { JWT_SECRET: secret(e.string(), { minLength: 16 }) },
      }),
    ).toThrow(EnvValidationError)

    // Post-validation check on schema returning whitespace-padded string also fails.
    const paddingSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate: () => ({ value: "               a" }),
      },
    }
    expect(() =>
      createEnv({
        source: { JWT_SECRET: "valid-input-longer-than-16" },
        server: { JWT_SECRET: secret(paddingSchema, { minLength: 16 }) },
      }),
    ).toThrow(EnvValidationError)
  })

  test("e.int() and e.port() reject objects, arrays, and booleans instead of coercing to 0", () => {
    const intSchema = e.int()
    const portSchema = e.port({ allowZero: true })

    for (const bad of [{}, [], true, false]) {
      const intRes = intSchema["~standard"].validate(bad)
      expect("issues" in intRes && intRes.issues && intRes.issues.length > 0).toBe(true)

      const portRes = portSchema["~standard"].validate(bad)
      expect("issues" in portRes && portRes.issues && portRes.issues.length > 0).toBe(true)
    }
  })

  test("redactErrorMessage redacts quoted 1-3 char secrets without corrupting static error text", () => {
    const echoingSchema = {
      "~standard": {
        version: 1 as const,
        vendor: "test",
        validate(val: unknown) {
          return { issues: [{ message: `Expected secret matching format; got "${String(val)}"` }] }
        },
      },
    }

    let errMsg = ""
    try {
      createEnv({
        source: { API_KEY: "e" },
        server: { API_KEY: secret(echoingSchema) },
      })
    } catch (err) {
      errMsg = (err as Error).message
    }
    expect(errMsg).toContain("Expected secret matching format; got [redacted]")
    expect(errMsg).not.toContain('got "e"')
  })

  test("hyperEnv() omits source when no explicit source was passed and supports testApp({ env })", async () => {
    const env = createEnv({
      server: {
        HYPER_TEST_DEFAULT_PORT: e.port({ default: 3000 }),
      },
    })

    const bridged = hyperEnv(env)
    expect("source" in bridged).toBe(false)
    expect(bridged.source).toBeUndefined()

    const app = new Hyper().env(bridged).get("/port", () => {
      const current = useEnv<{ HYPER_TEST_DEFAULT_PORT: number }>()
      return ok({ port: current.HYPER_TEST_DEFAULT_PORT })
    })

    const isolated = testApp(app, { env: { HYPER_TEST_DEFAULT_PORT: "4567" } })
    const res = await isolated.fetch(new Request("http://localhost/port"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ port: 4567 })
  })

  test("hyperEnv() copies only declared keys when an explicit source was passed", () => {
    const env = createEnv({
      source: {
        PORT: "8080",
        UNRELATED_HOST_SECRET: "should-not-be-copied",
      },
      server: {
        PORT: e.port(),
      },
    })

    const bridged = hyperEnv(env)
    expect(bridged.source).toEqual({ PORT: "8080" })
    expect("UNRELATED_HOST_SECRET" in (bridged.source ?? {})).toBe(false)
  })

  test("enforces clientPrefix on extends presets and rejects server/extends vs client key overlap", () => {
    const badPreset = defineEnvPreset("badPreset", {
      PUBLIC_TOKEN: e.string(),
    })

    expect(() =>
      createEnv({
        source: { PUBLIC_TOKEN: "abc" },
        clientPrefix: "PUBLIC_",
        extends: [badPreset],
      }),
    ).toThrow(/must not start with clientPrefix/)

    expect(() =>
      createEnv({
        source: { PUBLIC_TOKEN: "abc" },
        clientPrefix: "PUBLIC_",
        extends: [badPreset],
        client: { PUBLIC_TOKEN: e.string() },
      }),
    ).toThrow(/must not start with clientPrefix|cannot be declared in both/)
  })
})

describe("defineEnvSchema + e.binding()", () => {
  test("defineEnvSchema stays lazy, reports secrets, and omits bindings from toEnvExample()", async () => {
    const appEnv = defineEnvSchema({
      server: {
        STAGE: e.enum(["dev", "prod"] as const),
        API_SECRET: secret(e.string({ minLength: 8 })),
        KV: e.binding<{ get(key: string): string }>(),
      },
    })

    expect(getEnvSecrets(appEnv)).toEqual(["API_SECRET"])
    const example = await toEnvExample(appEnv)
    expect(example).toContain("STAGE=")
    expect(example).toContain("API_SECRET=")
    expect(example).not.toContain("KV=")

    const parsed = appEnv.parse({
      STAGE: "prod",
      API_SECRET: "super-secret",
      KV: { get: () => "ok" },
    })
    expect(parsed.STAGE).toBe("prod")
    expect(parsed.KV.get("k")).toBe("ok")
  })

  test("Hyper.env(appEnv) validates Cloudflare Worker env and exposes bindings on ctx.env", async () => {
    const appEnv = defineEnvSchema({
      server: {
        STAGE: e.string(),
        API_SECRET: secret(e.string({ minLength: 4 })),
        KV: e.binding<{ get(key: string): string }>(),
      },
    })

    const api = new Hyper().env(appEnv).get("/stage", ({ ctx }) => ({
      stage: ctx.env.STAGE,
      cached: ctx.env.KV.get("k"),
    }))
    const worker = cloudflare.serve(api)
    const env = {
      STAGE: "prod",
      API_SECRET: "s3cr",
      KV: { get: (key: string) => `val:${key}` },
    }
    const res = await worker.fetch(new Request("https://api.example.com/stage"), env)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ stage: "prod", cached: "val:k" })
  })
})
