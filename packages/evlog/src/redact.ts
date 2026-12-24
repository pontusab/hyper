/**
 * Logger configuration resolution and Hyper `env.secrets` redaction wiring for `@hyper/evlog`.
 */

import {
  type EvlogConfig,
  type RedactConfig,
  type WideEvent,
  initLogger,
  toLoggerConfig,
  toMiddlewareOptions,
} from "evlog"
import { type BaseEvlogOptions, redactEvent, resolveRedactConfig } from "evlog/toolkit"

export function hasLoggerConfigFields(options: EvlogConfig): boolean {
  return (
    options.service !== undefined ||
    options.environment !== undefined ||
    options.env !== undefined ||
    options.enabled !== undefined ||
    options.pretty !== undefined ||
    options.dev !== undefined ||
    options.sampling !== undefined ||
    options.silent !== undefined ||
    options.stringify !== undefined ||
    options.minLevel !== undefined
  )
}

export function mergeRedactWithSecrets(
  redact: boolean | RedactConfig | undefined,
  secrets: readonly string[],
): boolean | RedactConfig {
  // Explicit opt-out: caller accepted the risk of unredacted logs.
  if (redact === false) return false

  if (secrets.length === 0) {
    return redact === undefined ? true : redact
  }

  if (redact === undefined || redact === true) {
    return { paths: [...secrets] }
  }

  const existing = redact.paths ?? []
  const merged = new Set<string>(existing)
  for (const s of secrets) merged.add(s)
  return { ...redact, paths: [...merged] }
}

function applyRedactInPlace(event: WideEvent, cfg: RedactConfig): void {
  const masked = redactEvent(event, cfg)
  for (const key of Object.keys(event)) {
    if (!(key in masked)) {
      delete (event as Record<string, unknown>)[key]
    }
  }
  Object.assign(event, masked)
}

export function buildEffectiveMiddlewareOptions(
  options: EvlogConfig,
  secrets: readonly string[],
): BaseEvlogOptions {
  const managesGlobalLogger = hasLoggerConfigFields(options)
  const mergedRedact = mergeRedactWithSecrets(options.redact, secrets)
  const base = toMiddlewareOptions<BaseEvlogOptions>({
    ...options,
    redact: mergedRedact,
  })

  if (managesGlobalLogger) {
    initLogger(
      toLoggerConfig({
        ...options,
        redact: mergedRedact,
      }),
    )
  }

  const secretOnlyRedact =
    options.redact !== false && secrets.length > 0
      ? resolveRedactConfig({ builtins: false, paths: [...secrets] })
      : undefined

  // Guarantee `env.secrets` are redacted even when the user initialized
  // evlog globally before `app()` booted (which sets `globallyRedacted`),
  // and ensure `options.redact` still runs on stdout when no drain/enrich
  // is configured (`evlog` skips `runEnrichAndDrain` if both are absent).
  if (secretOnlyRedact) {
    const userEnrich = base.enrich
    return {
      ...base,
      async enrich(enrichCtx) {
        applyRedactInPlace(enrichCtx.event, secretOnlyRedact)
        if (userEnrich) {
          await userEnrich(enrichCtx)
          applyRedactInPlace(enrichCtx.event, secretOnlyRedact)
        }
      },
    }
  }

  if (!managesGlobalLogger && mergedRedact !== false && !base.enrich && !base.drain) {
    return {
      ...base,
      enrich() {},
    }
  }

  return base
}
