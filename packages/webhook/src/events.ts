/**
 * A webhook endpoint with one typed handler per event type.
 */

import { Hyper, HyperError, type RequestArgs, readBytesBody } from "@hyper/core"
import { assertValidSecrets, verifyWebhookSignature } from "./index.ts"

export interface WebhookEvent {
  readonly type: string
}

export interface WebhookEventArgs extends RequestArgs {
  /** The same on every retry of a delivery, so you can skip one you already handled. */
  readonly id: string
}

type EventOf<E extends WebhookEvent, T> = E extends unknown
  ? T extends E["type"]
    ? E
    : never
  : never

export type WebhookHandlers<E extends WebhookEvent> = {
  readonly [T in E["type"]]?: (event: EventOf<E, T>, args: WebhookEventArgs) => unknown
}

export interface VerifiedDelivery<E extends WebhookEvent> {
  readonly event: E
  /** Take it from what the signature covers, or a replay could change it. */
  readonly id: string
}

interface EventsConfig<E extends WebhookEvent> {
  readonly path: string
  /**
   * Handlers by event type. Types without one are acknowledged and ignored. If a handler
   * throws, the sender gets a `500` and sends the event again.
   */
  readonly on: WebhookHandlers<E>
  /** Largest payload read before its signature is checked. Default: 1 MiB. */
  readonly maxBytes?: number
}

/** Check signatures with the sender's own SDK. */
export interface WebhookEventsConfig<E extends WebhookEvent> extends EventsConfig<E> {
  /**
   * Check the signature over the exact bytes and return the event. Throw if it's invalid.
   * Return `null` to acknowledge a delivery without handling it.
   */
  readonly verify: (
    body: Uint8Array,
    headers: Headers,
  ) => VerifiedDelivery<E> | null | Promise<VerifiedDelivery<E> | null>
}

/** Check signatures with the built-in Standard Webhooks verifier. */
export interface SignedWebhookEventsConfig<E extends WebhookEvent> extends EventsConfig<E> {
  /** Signing secret, or several while you rotate them. */
  readonly secret: string | readonly string[]
  /** How old a delivery can be, in seconds. Default: 300. */
  readonly toleranceSec?: number
}

const DEFAULT_MAX_BYTES = 1024 * 1024
let utf8Decoder: TextDecoder | null = null

function getUtf8Decoder(): TextDecoder {
  return (utf8Decoder ??= new TextDecoder())
}

/**
 * Add a `POST` route that verifies each delivery and calls the handler for its type.
 * With `secret`, it accepts any Standard Webhooks sender: Resend, Clerk, Supabase, Svix, OpenAI.
 */
export function webhookEvents<E extends WebhookEvent = WebhookEvent & Record<string, unknown>>(
  config: WebhookEventsConfig<E> | SignedWebhookEventsConfig<E>,
): Hyper {
  const { path, on, maxBytes = DEFAULT_MAX_BYTES } = config
  const verify = "verify" in config ? config.verify : standardVerifier<E>(config)
  const handlers = new Map(Object.entries(on)) as Map<
    string,
    ((event: E, args: WebhookEventArgs) => unknown) | undefined
  >

  return new Hyper().post(
    path,
    { meta: { internal: true }, rawBody: true, bodyLimitBytes: maxBytes },
    async ({ req, ctx }) => {
      const body = await readBytesBody(req, { maxBytes })
      let delivery: VerifiedDelivery<E> | null
      try {
        delivery = await verify(body, req.headers)
      } catch (cause) {
        throw new HyperError({
          status: 401,
          code: "invalid_webhook",
          message: "The webhook's signature isn't valid.",
          cause,
        })
      }
      if (delivery !== null) {
        const { event, id } = delivery
        await handlers.get(event.type)?.(event, { req, ctx, id })
      }
      return { received: true }
    },
  )
}

function standardVerifier<E extends WebhookEvent>(
  config: SignedWebhookEventsConfig<E>,
): WebhookEventsConfig<E>["verify"] {
  const { secret, toleranceSec } = config
  const options = {
    provider: "standard" as const,
    secret,
    ...(toleranceSec !== undefined && { toleranceSec }),
  }
  assertValidSecrets(options)
  return (body, headers) => {
    const result = verifyWebhookSignature(headers, body, options)
    if (!result.ok) throw new Error(result.code)
    const event: unknown = JSON.parse(getUtf8Decoder().decode(body))
    if (
      event === null ||
      typeof event !== "object" ||
      typeof (event as { type?: unknown }).type !== "string"
    ) {
      throw new Error("invalid_payload")
    }
    return { event: event as E, id: result.id! }
  }
}
