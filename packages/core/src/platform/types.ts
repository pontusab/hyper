/**
 * Runtime-agnostic platform driver, cookie map, and async-context contracts
 * implemented identically by `platform/bun.ts`, `platform/web.ts`, and `platform/node.ts`.
 */

import type { PreparedRoute, RuntimeConfig } from "../runtime/dispatch.ts"
import type { BootedState } from "../runtime/plugins.ts"
import type { LaunchServerArgs } from "../runtime/server.ts"
import type { BunRoutes } from "../types.ts"

export type CookieSameSite = "strict" | "lax" | "none"

export interface CookieSetOptions {
  readonly domain?: string
  readonly expires?: Date | number | string
  readonly httpOnly?: boolean
  readonly maxAge?: number
  readonly partitioned?: boolean
  readonly path?: string
  readonly sameSite?: CookieSameSite
  readonly secure?: boolean
}

export interface CookieInit extends CookieSetOptions {
  readonly name: string
  readonly value: string
}

export interface CookieDeleteOptions {
  readonly domain?: string
  readonly path?: string
}

/**
 * Runtime-agnostic cookie map structurally compatible with `Bun.CookieMap`.
 * Lets `@hyper/core` type `cookies()` cleanly on Bun, Cloudflare Workers, Deno, and Node
 * without requiring `@types/bun`.
 */
export interface CookieMapLike {
  readonly size: number
  get(name: string): string | null
  has(name: string): boolean
  set(name: string, value: string, options?: CookieSetOptions): void
  set(options: CookieInit): void
  delete(name: string, options?: CookieDeleteOptions): void
  delete(options: CookieDeleteOptions & { readonly name: string }): void
  toSetCookieHeaders(): string[]
  toJSON(): Record<string, string>
  entries(): IterableIterator<[string, string]>
  keys(): IterableIterator<string>
  values(): IterableIterator<string>
  forEach(callback: (value: string, key: string) => void): void
  [Symbol.iterator](): IterableIterator<[string, string]>
}

/** Structural subset of `AsyncLocalStorage<T>` used by `defineEnv()` / `useEnv()`. */
export interface AsyncStoreLike<T> {
  getStore(): T | undefined
  run<R>(store: T, callback: () => R): R
}

export type PlatformRouteBuilder = (
  preparedRoutes: readonly PreparedRoute[],
  rt: RuntimeConfig,
  getBooted: () => BootedState | null,
  bootForRequest: (
    req: Request,
    https: boolean,
    onReady: (booted: BootedState) => Response | Promise<Response>,
  ) => Response | Promise<Response>,
  dispatch: (
    cr: PreparedRoute,
    params: Record<string, string>,
    req: Request,
    https: boolean,
    booted: BootedState,
    socketFramed?: boolean,
  ) => Response | Promise<Response>,
) => BunRoutes

export type PlatformServerLauncher = (args: LaunchServerArgs) => void
export type PlatformServerStopper = (server: unknown, drain: boolean) => Promise<void>

export interface DeriveRequestOptions {
  /** Replacement URL (e.g. prefix-stripped mount URL). Defaults to `req.url`. */
  readonly url?: string | URL
  /** Replacement headers. Defaults to `req.headers`. */
  readonly headers?: HeadersInit
  /** Replacement streaming body (e.g. size-limited `ReadableStream`). Defaults to `req.body`. */
  readonly body?: ReadableStream<Uint8Array> | null
}

/**
 * Compile-time selected runtime primitives provided by `@hyper/core/platform`
 * (`bun` on Bun, `node` on Node.js, `web` on Cloudflare Workers / Deno / Edge).
 */
export interface PlatformDriver {
  readonly name: "bun" | "node" | "web"
  readonly createCookieMap: (cookieHeader: string) => CookieMapLike
  readonly xxh3: (input: string | ArrayBufferView | ArrayBufferLike) => string
  readonly utf8ByteLength: (text: string) => number
  readonly timingSafeEqualStr: (a: string, b: string) => boolean
  readonly generateRequestId: () => string
  readonly readEnv: (key: string) => string | undefined
  readonly readAllEnv: () => Record<string, string | undefined>
  readonly createAsyncStore: <T>() => AsyncStoreLike<T> | null
}
