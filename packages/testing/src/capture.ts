/**
 * `captureEvents(app)` — attaches a plugin that siphons every wide log
 * event into an in-memory array, so tests can assert on observability
 * contracts (what routes emit, what redaction shape, etc.).
 *
 * We don't import @hyper/log here to keep the peer-dep boundary clean;
 * instead we install a plugin that records every response, including
 * errors and unmatched routes. Users can additionally plug
 * @hyper/log's `captureDrain` for full fidelity.
 */

import {
  type HyperApp,
  type HyperPlugin,
  type Route,
  type TestOverrides,
  testApp,
} from "@hyper/core"

export interface CapturedEvent {
  readonly method: string
  readonly path: string
  readonly status: number
  readonly durationMs: number
  readonly [k: string]: unknown
}

export interface EventCapture {
  readonly events: readonly CapturedEvent[]
  /** Convenience: find the first event matching a partial shape. */
  find(match: Partial<CapturedEvent>): CapturedEvent | undefined
  /** True if at least one event matches. */
  has(match: Partial<CapturedEvent>): boolean
  /** Clear recorded events — useful between test cases. */
  clear(): void
  /** Stop recording and detach. */
  stop(): void
  [Symbol.dispose](): void
  [Symbol.asyncDispose](): Promise<void>
}

/**
 * Install the capture plugin on a test-scoped app clone. Returns the
 * capture handle plus a new HyperApp with capture active.
 */
export function captureEvents(
  base: HyperApp,
  opts: TestOverrides = {},
): {
  readonly app: HyperApp
  readonly capture: EventCapture
} {
  const events: CapturedEvent[] = []
  const routes = new WeakMap<Request, Route>()
  const remember = ({ req, route }: { req: Request; route?: Route }): void => {
    if (route) routes.set(req, route)
  }
  let stopped = false
  const plugin: HyperPlugin = {
    name: "@hyper/testing:capture",
    request: {
      before: remember,
      onError: remember,
      onResponse({ req, res }) {
        if (stopped) return
        events.push({
          method: req.method,
          path: routes.get(req)?.path ?? new URL(req.url).pathname,
          status: res.status,
          durationMs: 0,
        })
      },
    },
  }
  const existing = opts.plugins ?? {}
  const app = testApp(base, {
    ...opts,
    plugins: { ...existing, add: [...(existing.add ?? []), plugin] },
  })
  const stop = (): void => {
    stopped = true
  }
  const capture: EventCapture = {
    get events() {
      return events
    },
    find: (m) => events.find((e) => matchesPartial(e, m)),
    has: (m) => events.some((e) => matchesPartial(e, m)),
    clear: () => {
      events.length = 0
    },
    stop,
    [Symbol.dispose]: stop,
    async [Symbol.asyncDispose]() {
      stop()
    },
  }
  return { app, capture }
}

function matchesPartial(ev: CapturedEvent, m: Partial<CapturedEvent>): boolean {
  for (const [k, v] of Object.entries(m)) {
    if ((ev as Record<string, unknown>)[k] !== v) return false
  }
  return true
}
