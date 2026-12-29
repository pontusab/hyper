/**
 * Pure Web Standards platform driver (`@hyper/core/platform` under `"workerd"` / `"default"`).
 *
 * Zero `Bun.*`, zero `Buffer`, zero `node:*` imports, and zero `Bun.serve` / `server.ts`
 * code — deploys cleanly to bare Cloudflare Workers (without `nodejs_compat`), Deno,
 * Vercel Edge, and browsers.
 */

import type { DrainableServer, LaunchServerArgs } from "../runtime/server.ts"
import type { BunRoutes, HtmlBundleLike, PageRuntime } from "../types.ts"
import { WebCookieMap } from "./cookies.ts"
import type {
  AsyncStoreLike,
  CookieMapLike,
  DeriveRequestOptions,
  PlatformDriver,
  PlatformRouteBuilder,
} from "./types.ts"

export function makeDerivedRequest(req: Request, opts: DeriveRequestOptions = {}): Request {
  if (opts.url !== undefined) {
    if (opts.headers === undefined && opts.body === undefined) {
      return new Request(opts.url, req)
    }
    const init: RequestInit & { duplex?: "half" } = {
      method: req.method,
      headers: opts.headers ?? req.headers,
      signal: req.signal,
      redirect: req.redirect,
    }
    const body = opts.body !== undefined ? opts.body : req.body
    if (body !== null) {
      init.body = body
      init.duplex = "half"
    }
    return new Request(opts.url, init)
  }
  const init: RequestInit & { duplex?: "half" } = {}
  if (opts.headers !== undefined) init.headers = opts.headers
  if (opts.body !== undefined) {
    init.body = opts.body
    if (opts.body !== null) init.duplex = "half"
  }
  return new Request(req, init)
}

export function makeTextResponse(
  body: string,
  init: ResponseInit,
  useDefaultInit = false,
): Response {
  return useDefaultInit ? new Response(body) : new Response(body, init)
}

export function makeJsonResponse(
  body: unknown,
  init: ResponseInit,
  _useDefaultInit = false,
): Response {
  const serialized = JSON.stringify(body)
  if (serialized === undefined) return Response.json(body, init)
  return new Response(serialized, init)
}

export function cloneStaticResponse(res: Response): Response {
  return res.clone()
}

export function assertValidHtmlBundle(
  path: string,
  _bundle: unknown,
): asserts _bundle is HtmlBundleLike {
  throw new Error(
    `Hyper.page("${path}"): \`.page()\` requires the Bun runtime (\`Bun.serve\` HTMLBundle bundler). ` +
      "Why: Bun HTMLBundle pages use Bun's built-in asset bundler and `Bun.file()`.\n" +
      "Fix: Serve static assets through your platform's asset layer (e.g. Cloudflare Workers Assets or a static handler) when running outside Bun.",
  )
}

export const PAGE_RUNTIME: PageRuntime = {
  validatePages: () => {
    throw new Error("@hyper/core: `.page()` requires the Bun runtime.")
  },
  matchPage: () => null,
  pageFetchResponse: () => {
    throw new Error("@hyper/core: `.page()` requires the Bun runtime.")
  },
  mountPagesOnBunRoutes: () => {},
}

let utf8Encoder: TextEncoder | null = null
function encodeUtf8(text: string): Uint8Array {
  return (utf8Encoder ??= new TextEncoder()).encode(text)
}

export function createCookieMap(cookieHeader: string): CookieMapLike {
  return new WebCookieMap(cookieHeader)
}

/** Exact UTF-8 byte length without allocating a `Uint8Array`. */
export function utf8ByteLength(text: string): number {
  const len = text.length
  let bytes = 0
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i)
    if (c < 0x80) {
      bytes += 1
    } else if (c < 0x800) {
      bytes += 2
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4
        i++
      } else {
        bytes += 3
      }
    } else {
      bytes += 3
    }
  }
  return bytes
}

/**
 * Fast, deterministic 64-bit non-cryptographic hash (two 32-bit `Math.imul` lanes
 * with Murmur3 finalization) returning lowercase hex.
 */
function hashBytes64(bytes: Uint8Array): string {
  let h1 = 0xdeadbeef ^ bytes.byteLength
  let h2 = 0x41c6ce57 ^ bytes.byteLength
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i]!
    h1 = Math.imul(h1 ^ b, 2654435761)
    h2 = Math.imul(h2 ^ b, 1597334677)
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
  const hi = (h2 >>> 0).toString(16)
  const lo = (h1 >>> 0).toString(16).padStart(8, "0")
  return `${hi}${lo}`
}

export function xxh3(input: string | ArrayBufferView | ArrayBufferLike): string {
  if (typeof input === "string") {
    return hashBytes64(encodeUtf8(input))
  }
  if (ArrayBuffer.isView(input)) {
    return hashBytes64(new Uint8Array(input.buffer, input.byteOffset, input.byteLength))
  }
  return hashBytes64(new Uint8Array(input))
}

/** Constant-time UTF-8 string comparison using pure Web Standards. */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const bytesA = encodeUtf8(a)
  const bytesB = encodeUtf8(b)
  const lenA = bytesA.byteLength
  const lenB = bytesB.byteLength
  const rhs = lenA === lenB ? bytesB : bytesA
  let diff = lenA ^ lenB
  for (let i = 0; i < lenA; i++) {
    diff |= bytesA[i]! ^ rhs[i]!
  }
  return diff === 0
}

export function generateRequestId(): string {
  return crypto.randomUUID()
}

interface GlobalWithRuntime {
  readonly process?: { readonly env?: Record<string, string | undefined> }
  readonly AsyncLocalStorage?: new <T>() => AsyncStoreLike<T>
}

export function readEnv(key: string): string | undefined {
  return (globalThis as GlobalWithRuntime).process?.env?.[key]
}

export function readAllEnv(): Record<string, string | undefined> {
  return (globalThis as GlobalWithRuntime).process?.env ?? {}
}

export function createAsyncStore<T>(): AsyncStoreLike<T> | null {
  const Store = (globalThis as GlobalWithRuntime).AsyncLocalStorage
  return typeof Store === "function" ? new Store<T>() : null
}

/** No-op on Web Standards runtimes (routing always runs through `app.fetch()`). */
export const buildBunRoutes: PlatformRouteBuilder = (): BunRoutes => ({})

/** Fails fast with an actionable guide when `.listen()` is invoked outside Bun. */
export function launchServer(_args: LaunchServerArgs): void {
  throw new Error(
    "@hyper/core: `.listen()` requires the Bun runtime (`Bun.serve`).\n" +
      "  Why: `.listen()` starts a native `Bun.serve` HTTP server.\n" +
      "  Fix: Use `node.serve(app)` from `@hyper/core/node` on Node.js, `cloudflare.serve(app)` from `@hyper/core/cloudflare` on Cloudflare Workers, or `Deno.serve(app.fetch)` on Deno.",
  )
}

export async function stopServer(
  _owner: DrainableServer,
  _server: unknown,
  _drain?: boolean,
  _drainLimitMs?: number,
): Promise<void> {}

export const webPlatform: PlatformDriver = {
  name: "web",
  createCookieMap,
  xxh3,
  utf8ByteLength,
  timingSafeEqualStr,
  generateRequestId,
  readEnv,
  readAllEnv,
  createAsyncStore,
}

export const platform: PlatformDriver = webPlatform
