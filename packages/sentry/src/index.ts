/**
 * @hyper/sentry — reports unexpected errors to Sentry.
 *
 * Hyper turns every error into a response, so Sentry's own `Bun.serve` instrumentation
 * traces requests but never sees what a handler threw. This plugin reports it, named after
 * the route. Errors meant for the caller, such as a `404` or failed validation, are left out.
 *
 * Call `Sentry.init()` in a file loaded with `--preload`, before the app is imported.
 */

import { type HyperPlugin, type RequestArgs, isClientError } from "@hyper/core"
import type * as SentryBun from "@sentry/bun"

/** The parts of the Sentry SDK used here. Pass the whole module: `sentry(Sentry)`. */
export type SentrySdk = Pick<typeof SentryBun, "captureException" | "flush" | "withScope"> &
  Partial<Pick<typeof SentryBun, "getActiveSpan" | "getRootSpan" | "updateSpanName">>

export interface SentryConfig {
  /**
   * The signed-in user, attached to the error. Nothing is attached by default. Return only
   * what you want stored in Sentry.
   */
  readonly user?: (args: RequestArgs) => SentryBun.User | null | undefined
  /** Return `true` to skip an error that would be reported. */
  readonly ignore?: (error: unknown) => boolean
  /** How long shutdown waits for pending reports, in ms. Default: 2000. */
  readonly flushTimeoutMs?: number
}

/** Report unexpected errors to Sentry. They're still printed to stderr. */
export function sentry(sdk: SentrySdk, config: SentryConfig = {}): HyperPlugin {
  const { user, ignore, flushTimeoutMs = 2_000 } = config

  return {
    name: "@hyper/sentry",
    request: {
      before({ route }) {
        if (!route) return
        const active = sdk.getActiveSpan?.()
        if (!active) return
        const root = sdk.getRootSpan?.(active) ?? active
        const name = `${route.method} ${route.path}`
        sdk.updateSpanName?.(root, name)
        root.setAttribute("http.route", route.path)
      },
      onError({ req, ctx, error, route }) {
        if (isClientError(error) || ignore?.(error) === true) return
        sdk.withScope((scope) => {
          // The pattern, not the URL, so `/users/1` and `/users/2` are one issue.
          if (route) scope.setTransactionName(`${route.method} ${route.path}`)
          const requestId = (ctx as { _logRequestId?: unknown })._logRequestId
          if (typeof requestId === "string") scope.setTag("request_id", requestId)
          try {
            const who = user?.({ req, ctx })
            if (who) scope.setUser(who)
          } catch (e) {
            // Losing the name is better than losing the report.
            console.error("sentry: `user` failed", e)
          }
          sdk.captureException(error, { mechanism: { type: "auto.http.hyper", handled: false } })
        })
      },
    },
    async dispose() {
      await sdk.flush(flushTimeoutMs)
    },
  }
}
