/**
 * OAuth 2.1 Resource Server support for MCP servers:
 *   - RFC 9728 OAuth 2.0 Protected Resource Metadata (`/.well-known/oauth-protected-resource`)
 *   - RFC 8707 Resource Indicator audience validation (`aud` === `resource`)
 *   - RFC 6750 Bearer `WWW-Authenticate` challenges (`401` + `403 insufficient_scope`)
 */

import { DEFAULT_SECURITY, applyDefaultHeaders } from "@hyper/core"

const WELL_KNOWN_PREFIX = "/.well-known/oauth-protected-resource"

export interface McpOAuthPrincipal {
  readonly sub?: string
  /** Granted scopes (array or space-delimited string, e.g. JWT `scope` / `scp`). */
  readonly scopes?: readonly string[] | string
  /**
   * Token audience (`aud` claim). MUST include `oauth.resource` (RFC 8707)
   * unless `oauth.allowMissingAudience` is explicitly enabled.
   */
  readonly audience?: string | readonly string[]
}

export interface McpOAuthConfig {
  /**
   * Canonical resource URI for this MCP server (e.g. `"https://api.example.com/mcp"`).
   * HTTPS is required except for loopback hosts (`localhost`, `127.0.0.1`, `[::1]`).
   */
  readonly resource: string
  /** One or more OAuth 2.1 authorization server issuer URLs advertised in RFC 9728 metadata. */
  readonly authorizationServers: readonly string[]
  /** Optional scopes supported by this MCP resource server (advertised in metadata). */
  readonly scopesSupported?: readonly string[]
  /** Optional URL to human-readable documentation for this MCP resource. */
  readonly resourceDocumentation?: string
  /** Optional explicit RFC 9728 metadata URL override advertised in `WWW-Authenticate`. */
  readonly resourceMetadataUrl?: string
  /**
   * Verify a Bearer access token presented to this MCP server.
   * Fails closed on every falsy return (`null`, `undefined`, `false`) or thrown error.
   */
  readonly verifyToken: (
    token: string,
    req: Request,
  ) =>
    | McpOAuthPrincipal
    | null
    | undefined
    | false
    | Promise<McpOAuthPrincipal | null | undefined | false>
  /**
   * Required scopes per tool name (e.g. `{ "invoices.create": ["invoices:write"] }`).
   * Missing scopes return `403 Forbidden` with `WWW-Authenticate: Bearer error="insufficient_scope"`.
   */
  readonly toolScopes?: Readonly<Record<string, readonly string[]>>
  /** Default scopes required on every authenticated MCP request. */
  readonly requiredScopes?: readonly string[]
  /**
   * Allow tokens whose `verifyToken` result omits `audience`.
   * Defaults to `false` (fail closed per RFC 8707).
   * Risk: enabling this allows access tokens minted for another API to be replayed
   * against this MCP server unless `verifyToken` already enforces audience binding.
   */
  readonly allowMissingAudience?: boolean
  /** Allow non-HTTPS URLs for non-loopback hosts (private networks only). Defaults to `false`. */
  readonly allowInsecureHttp?: boolean
}

export interface ProtectedResourceMetadataDocument {
  readonly resource: string
  readonly authorization_servers: readonly string[]
  readonly bearer_methods_supported: readonly ["header"]
  readonly scopes_supported?: readonly string[]
  readonly resource_documentation?: string
}

export interface CompiledMcpOAuth {
  readonly metadataPaths: ReadonlySet<string>
  readonly metadataUrl: string
  readonly metadataResponse: () => Response
  readonly authenticate: (
    req: Request,
  ) => Promise<
    | { ok: true; principal: McpOAuthPrincipal; scopes: ReadonlySet<string> }
    | { ok: false; response: Response }
  >
  readonly requireToolScopes: (
    toolName: string,
    grantedScopes: ReadonlySet<string>,
  ) => Response | null
}

function isLoopbackHost(hostname: string): boolean {
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]"
  )
}

function assertOAuthUrl(raw: string, label: string, allowInsecureHttp: boolean): URL {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`@hyper/mcp: ${label} must be a valid URL.`)
  }
  if (url.hash) {
    throw new Error(`@hyper/mcp: ${label} must not contain a URI fragment.`)
  }
  if (url.protocol !== "https:") {
    const allowed = url.protocol === "http:" && (allowInsecureHttp || isLoopbackHost(url.hostname))
    if (!allowed) {
      throw new Error(
        `@hyper/mcp: ${label} must use https:// (received ${url.protocol}//${url.host}).`,
      )
    }
  }
  return url
}

function quoteHeaderParam(value: string): string {
  const clean = value.replace(/[\r\n]/g, "")
  return `"${clean.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`
}

function formatWwwAuthenticate(params: {
  readonly resourceMetadataUrl: string
  readonly error?: "invalid_token" | "insufficient_scope"
  readonly scope?: readonly string[]
}): string {
  const parts: string[] = []
  if (params.error) parts.push(`error=${quoteHeaderParam(params.error)}`)
  if (params.scope && params.scope.length > 0) {
    parts.push(`scope=${quoteHeaderParam(params.scope.join(" "))}`)
  }
  parts.push(`resource_metadata=${quoteHeaderParam(params.resourceMetadataUrl)}`)
  return `Bearer ${parts.join(", ")}`
}

function parseScopes(raw: McpOAuthPrincipal["scopes"]): ReadonlySet<string> {
  if (!raw) return new Set()
  if (typeof raw === "string") {
    return new Set(raw.split(/\s+/).filter((s) => s.length > 0))
  }
  return new Set(raw.filter((s) => typeof s === "string" && s.length > 0))
}

function normalizeResourceForAudience(uri: string): string {
  try {
    const u = new URL(uri)
    if (u.pathname === "/" && !u.search) return u.origin
    return u.href.replace(/\/+$/, "")
  } catch {
    return uri.replace(/\/+$/, "")
  }
}

function audienceMatches(
  aud: McpOAuthPrincipal["audience"],
  expectedResource: string,
  allowMissingAudience: boolean,
): boolean {
  if (aud === undefined) return allowMissingAudience
  const target = normalizeResourceForAudience(expectedResource)
  const candidates = typeof aud === "string" ? [aud] : Array.isArray(aud) ? aud : []
  return candidates.some(
    (entry) => typeof entry === "string" && normalizeResourceForAudience(entry) === target,
  )
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.get("authorization")
  if (!header) return null
  for (let i = 0; i < header.length; i++) {
    const code = header.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return null
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim())
  return match?.[1] ?? null
}

type MetadataConfig = Pick<
  McpOAuthConfig,
  | "resource"
  | "authorizationServers"
  | "scopesSupported"
  | "resourceDocumentation"
  | "allowInsecureHttp"
>

function buildMetadataDoc(config: MetadataConfig): {
  readonly resourceUrl: URL
  readonly doc: ProtectedResourceMetadataDocument
} {
  const allowInsecure = config.allowInsecureHttp === true
  const resourceUrl = assertOAuthUrl(config.resource, "oauth.resource", allowInsecure)
  if (!Array.isArray(config.authorizationServers) || config.authorizationServers.length === 0) {
    throw new Error("@hyper/mcp: oauth.authorizationServers must contain at least one issuer URL.")
  }
  for (const issuer of config.authorizationServers) {
    assertOAuthUrl(issuer, "oauth.authorizationServers", allowInsecure)
  }
  if (config.resourceDocumentation) {
    assertOAuthUrl(config.resourceDocumentation, "oauth.resourceDocumentation", allowInsecure)
  }

  return {
    resourceUrl,
    doc: {
      resource: config.resource,
      authorization_servers: [...config.authorizationServers],
      bearer_methods_supported: ["header"],
      ...(config.scopesSupported &&
        config.scopesSupported.length > 0 && {
          scopes_supported: [...config.scopesSupported],
        }),
      ...(config.resourceDocumentation && {
        resource_documentation: config.resourceDocumentation,
      }),
    },
  }
}

/**
 * Build an RFC 9728 `/.well-known/oauth-protected-resource` JSON `Response`.
 * Useful when mounting `mcp.handle` under a sub-path (e.g. `/mcp`) while serving
 * the well-known document at the origin root.
 */
export function protectedResourceMetadata(config: MetadataConfig): Response {
  const { resourceUrl, doc } = buildMetadataDoc(config)
  const https = resourceUrl.protocol === "https:"
  const emitHsts =
    https &&
    DEFAULT_SECURITY.hstsEnv !== false &&
    (process.env.NODE_ENV ?? "development") === DEFAULT_SECURITY.hstsEnv
  const res = Response.json(doc, {
    status: 200,
    headers: { "cache-control": "public, max-age=300" },
  })
  return applyDefaultHeaders(res, { https, emitHsts })
}

export function compileMcpOAuth(config: McpOAuthConfig): CompiledMcpOAuth {
  const allowInsecure = config.allowInsecureHttp === true
  const { resourceUrl, doc } = buildMetadataDoc(config)
  if (typeof config.verifyToken !== "function") {
    throw new Error("@hyper/mcp: oauth.verifyToken must be a function.")
  }

  const resourcePath = resourceUrl.pathname === "/" ? "" : resourceUrl.pathname.replace(/\/+$/, "")
  const derivedMetadataUrl = `${resourceUrl.origin}${WELL_KNOWN_PREFIX}${resourcePath}`
  const metadataUrl = config.resourceMetadataUrl
    ? assertOAuthUrl(config.resourceMetadataUrl, "oauth.resourceMetadataUrl", allowInsecure).href
    : derivedMetadataUrl

  const metadataPaths = new Set<string>([WELL_KNOWN_PREFIX])
  if (resourcePath) {
    metadataPaths.add(`${WELL_KNOWN_PREFIX}${resourcePath}`)
  }

  const metadataJson = JSON.stringify(doc)

  const metadataResponse = () =>
    new Response(metadataJson, {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=300",
      },
    })

  const unauthorized = (error?: "invalid_token"): Response =>
    Response.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "unauthorized" },
      },
      {
        status: 401,
        headers: {
          "www-authenticate": formatWwwAuthenticate({
            resourceMetadataUrl: metadataUrl,
            ...(error && { error }),
            ...(config.requiredScopes &&
              config.requiredScopes.length > 0 && { scope: config.requiredScopes }),
          }),
        },
      },
    )

  const insufficientScope = (required: readonly string[]): Response =>
    Response.json(
      {
        jsonrpc: "2.0",
        id: null,
        error: { code: -32001, message: "insufficient_scope" },
      },
      {
        status: 403,
        headers: {
          "www-authenticate": formatWwwAuthenticate({
            resourceMetadataUrl: metadataUrl,
            error: "insufficient_scope",
            scope: required,
          }),
        },
      },
    )

  const requiredBaseScopes = config.requiredScopes ?? []
  const allowMissingAudience = config.allowMissingAudience === true

  const authenticate: CompiledMcpOAuth["authenticate"] = async (req) => {
    const token = extractBearerToken(req)
    if (!token) {
      return { ok: false, response: unauthorized() }
    }

    let principal: McpOAuthPrincipal | null | undefined | false
    try {
      principal = await config.verifyToken(token, req)
    } catch (err) {
      console.error(
        `@hyper/mcp: oauth.verifyToken failed: ${err instanceof Error ? err.message : String(err)}`,
      )
      return { ok: false, response: unauthorized("invalid_token") }
    }

    // Fail closed on every falsy or non-object return value.
    if (!principal || typeof principal !== "object") {
      return { ok: false, response: unauthorized("invalid_token") }
    }

    // RFC 8707: reject tokens minted for a different resource audience (or missing `aud` unless opted in).
    if (!audienceMatches(principal.audience, config.resource, allowMissingAudience)) {
      return { ok: false, response: unauthorized("invalid_token") }
    }

    const granted = parseScopes(principal.scopes)
    if (requiredBaseScopes.length > 0 && requiredBaseScopes.some((s) => !granted.has(s))) {
      return { ok: false, response: insufficientScope(requiredBaseScopes) }
    }

    return { ok: true, principal, scopes: granted }
  }

  const requireToolScopes: CompiledMcpOAuth["requireToolScopes"] = (toolName, grantedScopes) => {
    const required =
      config.toolScopes && Object.hasOwn(config.toolScopes, toolName)
        ? config.toolScopes[toolName]
        : undefined
    if (!required || required.length === 0) return null
    if (required.some((s) => !grantedScopes.has(s))) {
      const union = [...new Set([...requiredBaseScopes, ...required])]
      return insufficientScope(union)
    }
    return null
  }

  return {
    metadataPaths,
    metadataUrl,
    metadataResponse,
    authenticate,
    requireToolScopes,
  }
}
