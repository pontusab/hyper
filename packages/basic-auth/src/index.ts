/**
 * @hyper/basic-auth — constant-time HTTP Basic Authentication for Hyper.
 *
 * Pre-hashes static credentials with SHA-256 and always executes a
 * constant-time `timingSafeEqual` check (even for unknown usernames) to
 * eliminate timing side-channels and username enumeration.
 */

import { createHash, timingSafeEqual } from "node:crypto"
import {
  type HyperErrorPayload,
  type Middleware,
  type TypedMiddleware,
  type TypedResponse,
  isThenable,
  tagMiddleware,
} from "@hyper/core"

export interface BasicAuthConfig {
  /** Single static username (paired with `password`). */
  readonly username?: string
  /** Single static password (paired with `username`). */
  readonly password?: string
  /** Multiple static `username -> password` pairs. */
  readonly users?: Readonly<Record<string, string>>
  /** Custom sync or async credential verifier. */
  readonly verify?: (username: string, password: string, req: Request) => boolean | Promise<boolean>
  /** Challenge realm shown by browsers in `WWW-Authenticate`. Default: `"Restricted"`. */
  readonly realm?: string
}

declare module "@hyper/core" {
  interface AppContext {
    readonly basicUser?: string
  }
}

let dummyDigest: Buffer | null = null

function getDummyDigest(): Buffer {
  return (dummyDigest ??= createHash("sha256").update("hyper:basic-auth:dummy").digest())
}

function digestOf(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest()
}

function parseBasicHeader(
  header: string | null,
): { readonly username: string; readonly password: string } | null {
  if (!header || header.length <= 6 || header.charCodeAt(5) !== 32) return null
  if (
    (header.charCodeAt(0) | 32) !== 98 /* b */ ||
    (header.charCodeAt(1) | 32) !== 97 /* a */ ||
    (header.charCodeAt(2) | 32) !== 115 /* s */ ||
    (header.charCodeAt(3) | 32) !== 105 /* i */ ||
    (header.charCodeAt(4) | 32) !== 99 /* c */
  ) {
    return null
  }
  const encoded = header.slice(6).trim()
  if (!encoded) return null
  const decoded = Buffer.from(encoded, "base64").toString("utf8")
  const colon = decoded.indexOf(":")
  if (colon === -1) return null
  return {
    username: decoded.slice(0, colon),
    password: decoded.slice(colon + 1),
  }
}

export function basicAuth(
  config: BasicAuthConfig,
): TypedMiddleware<
  TypedResponse<401, HyperErrorPayload<401, "unauthorized">>,
  { readonly basicUser: string }
> {
  const hasSingle = config.username !== undefined && config.password !== undefined
  const hasUsers = config.users !== undefined && Object.keys(config.users).length > 0
  const hasVerify = config.verify !== undefined

  if (!hasSingle && !hasUsers && !hasVerify) {
    throw new Error(
      "@hyper/basic-auth: supply `username`/`password`, `users`, or `verify`. " +
        "Why: basicAuth() has no credentials to check against. " +
        'Fix: pass `{ username, password }`, `{ users: { admin: "..." } }`, or `{ verify }`.',
    )
  }

  const passwords = [...(hasSingle ? [config.password] : []), ...Object.values(config.users ?? {})]
  if (passwords.some((p) => typeof p !== "string" || p === "")) {
    throw new Error(
      "@hyper/basic-auth: a password is empty. " +
        "Why: this usually means an environment variable isn't set. " +
        "Fix: set the variable, or remove the user.",
    )
  }

  // Pre-hash static passwords into fixed-length 32-byte SHA-256 digests.
  const staticDigests = new Map<string, Buffer>()
  if (hasSingle) {
    staticDigests.set(config.username!, digestOf(config.password!))
  }
  if (config.users !== undefined) {
    for (const [u, p] of Object.entries(config.users)) {
      staticDigests.set(u, digestOf(p))
    }
  }

  const realm = (config.realm ?? "Restricted").replace(/["\r\n]/g, "")
  const unauthInit: ResponseInit = {
    status: 401,
    headers: new Headers({
      "content-type": "application/json",
      "www-authenticate": `Basic realm="${realm}", charset="UTF-8"`,
    }),
  }
  const unauthorized = (): Response => new Response('{"error":"unauthorized"}', unauthInit)
  const verify = config.verify

  const mw: Middleware = ({ ctx, req, next }) => {
    const creds = parseBasicHeader(req.headers.get("authorization"))
    if (creds === null) return unauthorized()

    if (staticDigests.size > 0) {
      const expected = staticDigests.get(creds.username)
      const actual = digestOf(creds.password)
      // Always perform timingSafeEqual even when username is unknown.
      const matched =
        timingSafeEqual(actual, expected ?? getDummyDigest()) && expected !== undefined
      if (matched) {
        ;(ctx as { basicUser?: string }).basicUser = creds.username
        return next()
      }
    }

    if (verify === undefined) return unauthorized()

    const checked = verify(creds.username, creds.password, req)
    if (isThenable<boolean>(checked)) {
      return checked.then((ok) => {
        if (!ok) return unauthorized()
        ;(ctx as { basicUser?: string }).basicUser = creds.username
        return next()
      })
    }

    if (!checked) return unauthorized()
    ;(ctx as { basicUser?: string }).basicUser = creds.username
    return next()
  }
  return tagMiddleware(mw, "@hyper/basic-auth")
}
