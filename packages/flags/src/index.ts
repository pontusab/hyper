/**
 * @hyper/flags — feature flags on `ctx.flags`, from any OpenFeature provider.
 *
 * OpenFeature is the open standard for flags. LaunchDarkly, PostHog, Datadog, and others
 * have providers for it, so you can switch services without touching your routes.
 */

import type { HyperPlugin, RequestArgs } from "@hyper/core"
import type { Client, EvaluationContext, JsonValue } from "@openfeature/server-sdk"

/** The parts of the OpenFeature SDK used here. Pass `OpenFeature` itself. */
export interface OpenFeatureSdk {
  readonly getClient: () => Client
  readonly close: () => Promise<void>
}

export interface FlagsConfig {
  /**
   * Who the flags are for. `targetingKey` is the user's ID, and other fields can be used in
   * targeting rules. Read the first time a request asks for a flag, and once at most.
   */
  readonly context?: (
    args: RequestArgs,
  ) => EvaluationContext | null | undefined | Promise<EvaluationContext | null | undefined>
}

/**
 * Flags for one request, as `ctx.flags`. The default is returned when the flag doesn't
 * exist, has another type, or the service can't be reached.
 */
export interface RequestFlags {
  boolean(key: string, defaultValue: boolean): Promise<boolean>
  string(key: string, defaultValue: string): Promise<string>
  number(key: string, defaultValue: number): Promise<number>
  object<T extends JsonValue>(key: string, defaultValue: T): Promise<T>
}

declare module "@hyper/core" {
  interface AppContext {
    readonly flags?: RequestFlags
  }
}

/** Add `ctx.flags`. Set the provider with `OpenFeature.setProviderAndWait()` first. */
export function flags(sdk: OpenFeatureSdk, config: FlagsConfig = {}): HyperPlugin {
  const client = sdk.getClient()

  return {
    name: "@hyper/flags",
    request: {
      before({ req, ctx }) {
        let loading: Promise<EvaluationContext | null> | undefined
        const context = (): Promise<EvaluationContext | null> =>
          (loading ??= (async () => {
            try {
              return (await config.context?.({ req, ctx })) ?? {}
            } catch (e) {
              console.error("flags: `context` failed", e)
              return null
            }
          })())

        const flags: RequestFlags = {
          boolean: async (key, value) => {
            const evalCtx = await context()
            return evalCtx === null ? value : client.getBooleanValue(key, value, evalCtx)
          },
          string: async (key, value) => {
            const evalCtx = await context()
            return evalCtx === null ? value : client.getStringValue(key, value, evalCtx)
          },
          number: async (key, value) => {
            const evalCtx = await context()
            return evalCtx === null ? value : client.getNumberValue(key, value, evalCtx)
          },
          object: async <T extends JsonValue>(key: string, value: T) => {
            const evalCtx = await context()
            return evalCtx === null ? value : client.getObjectValue<T>(key, value, evalCtx)
          },
        }
        ;(ctx as { flags?: RequestFlags }).flags = flags
      },
    },
    async dispose() {
      await sdk.close()
    },
  }
}
