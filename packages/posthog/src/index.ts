/**
 * @hyper/posthog — product analytics and error tracking with PostHog.
 *
 * Puts `ctx.posthog` on every request, already tied to the user. Events are sent in the
 * background, and whatever is left goes out on shutdown. For feature flags, use
 * `@hyper/flags` with PostHog's OpenFeature provider.
 */

import { type HyperPlugin, type RequestArgs, isClientError } from "@hyper/core"
import type { PostHog } from "posthog-node"

export interface PostHogConfig {
  /**
   * The user's ID, the same one your frontend passes to `posthog.identify()`. Read when an
   * event is captured, so auth middleware has already run. Without one, events are anonymous.
   */
  readonly distinctId?: (args: RequestArgs) => string | null | undefined
  /** Report unexpected errors to PostHog error tracking. Default: `true`. */
  readonly captureErrors?: boolean
}

export interface CaptureOptions {
  /** Whose event it is, when it isn't the current user's. */
  readonly distinctId?: string
  /** Groups the event belongs to, such as `{ company: "acme" }`. */
  readonly groups?: Record<string, string | number>
}

declare module "@hyper/core" {
  interface AppContext {
    readonly posthog?: RequestPostHog
  }
}

/** PostHog for one request, as `ctx.posthog`. */
export interface RequestPostHog {
  /** Record an event for the current user. Returns right away. */
  capture(event: string, properties?: Record<string, unknown>, opts?: CaptureOptions): void
}

/** Add `ctx.posthog`, and report unexpected errors. */
export function posthog(
  client: Pick<PostHog, "capture" | "captureException" | "shutdown">,
  config: PostHogConfig = {},
): HyperPlugin {
  const { distinctId, captureErrors = true } = config
  const identify = (args: RequestArgs): string | undefined => {
    try {
      return distinctId?.(args) || undefined
    } catch (e) {
      // Analytics mustn't fail the request, or hide the error being reported.
      console.error("posthog: `distinctId` failed", e)
      return undefined
    }
  }

  return {
    name: "@hyper/posthog",
    request: {
      before({ req, ctx }) {
        const posthog: RequestPostHog = {
          capture(event, properties = {}, opts = {}) {
            const id = opts.distinctId ?? identify({ req, ctx })
            client.capture({
              event,
              properties,
              // Left out, the SDK records it without creating a person.
              ...(id !== undefined && { distinctId: id }),
              ...(opts.groups !== undefined && { groups: opts.groups }),
            })
          },
        }
        ;(ctx as { posthog?: RequestPostHog }).posthog = posthog
      },
      ...(captureErrors && {
        onError({ req, ctx, error, route }) {
          if (isClientError(error)) return
          const id = identify({ req, ctx })
          client.captureException(error, {
            ...(id !== undefined && { distinctId: id }),
            properties: {
              method: req.method,
              // The pattern, since a URL can hold IDs and tokens.
              ...(route && { route: route.path }),
            },
          })
        },
      }),
    },
    async dispose() {
      await client.shutdown()
    },
  }
}
