/**
 * `@hyper/react/server` — React 19 streaming SSR, static HTML / React Email rendering,
 * and XSS-safe hydration state serialization for Hyper route handlers.
 */

import type { ReactElement } from "react"
import { renderToReadableStream, renderToStaticMarkup } from "react-dom/server"

const HTML_CONTENT_TYPE = "text/html; charset=utf-8"
const DEFAULT_HTML_HEADERS: Readonly<Record<string, string>> = {
  "content-type": HTML_CONTENT_TYPE,
}
const DEFAULT_HTML_INIT: ResponseInit = { status: 200, headers: DEFAULT_HTML_HEADERS }
const SAFE_HTML_ID_RE = /^[A-Za-z_][A-Za-z0-9_:-]*$/
const SAFE_NONCE_RE = /^[A-Za-z0-9+/=_-]+$/
const UNSAFE_JSON_CHARS_RE = /[<>&\u2028\u2029]/g
const JSON_ESCAPES: Readonly<Record<string, string>> = {
  "<": "\\u003c",
  ">": "\\u003e",
  "&": "\\u0026",
  "\u2028": "\\u2028",
  "\u2029": "\\u2029",
}

const DEFAULT_SHELL_ERROR_HTML =
  "<!doctype html><html><head><title>Internal Server Error</title></head><body><h1>Internal Server Error</h1></body></html>"

export interface RenderStreamOptions {
  /** HTTP status code when the shell renders successfully. Default: `200`. */
  readonly status?: number
  /** Additional response headers (`content-type` defaults to `text/html; charset=utf-8`). */
  readonly headers?: HeadersInit
  /** Request `AbortSignal` (`req.signal`) to abort React SSR if the client disconnects. */
  readonly signal?: AbortSignal
  /** Classic `<script src>` URLs injected by React's streaming bootstrap. */
  readonly bootstrapScripts?: readonly string[]
  /** ES module `<script type="module" src>` URLs injected by React's streaming bootstrap. */
  readonly bootstrapModules?: readonly string[]
  /** Inline bootstrap script content evaluated before hydration. */
  readonly bootstrapScriptContent?: string
  /** CSP nonce applied to React-injected inline scripts. */
  readonly nonce?: string
  /** Prefix for `useId()` across multiple React roots. */
  readonly identifierPrefix?: string
  /** Wait for all Suspense boundaries before flushing (useful for crawlers/SEO bots). */
  readonly waitForAllReady?: boolean
  /** Error callback invoked for shell or streaming boundary errors (logged; never sent to clients). */
  readonly onError?: (error: unknown) => void
  /** Custom fallback response when rendering the initial shell throws. */
  readonly onShellError?: (error: unknown) => Response | string
}

export interface RenderHtmlOptions {
  /** HTTP status code. Default: `200`. */
  readonly status?: number
  /** Additional response headers (`content-type` defaults to `text/html; charset=utf-8`). */
  readonly headers?: HeadersInit
  /** Prepend `<!doctype html>` when not already present. Default: `true`. */
  readonly doctype?: boolean
}

function buildHtmlHeaders(extra?: HeadersInit): HeadersInit {
  if (extra === undefined) return DEFAULT_HTML_HEADERS
  const headers = new Headers(extra)
  headers.delete("server")
  if (!headers.has("content-type")) headers.set("content-type", HTML_CONTENT_TYPE)
  return headers
}

/** Zero-allocation case-insensitive check for leading `<!doctype` after optional whitespace. */
function startsWithDoctype(markup: string): boolean {
  let i = 0
  const len = markup.length
  while (i < len && markup.charCodeAt(i) <= 32) i++
  if (len - i < 9) return false
  return (
    markup.charCodeAt(i) === 60 && // '<'
    markup.charCodeAt(i + 1) === 33 && // '!'
    (markup.charCodeAt(i + 2) | 32) === 100 && // 'd'
    (markup.charCodeAt(i + 3) | 32) === 111 && // 'o'
    (markup.charCodeAt(i + 4) | 32) === 99 && // 'c'
    (markup.charCodeAt(i + 5) | 32) === 116 && // 't'
    (markup.charCodeAt(i + 6) | 32) === 121 && // 'y'
    (markup.charCodeAt(i + 7) | 32) === 112 && // 'p'
    (markup.charCodeAt(i + 8) | 32) === 101 // 'e'
  )
}

/**
 * Stream a React 19 element as a Web Standard `Response` using `renderToReadableStream`.
 *
 * Returns a plain `Response` so Hyper's `finalize()` applies configured `security.headers`,
 * CSP, and strips the `server` header automatically. Shell errors never leak stack traces.
 */
export async function renderStream(
  element: ReactElement,
  opts: RenderStreamOptions = {},
): Promise<Response> {
  if (opts.nonce !== undefined && !SAFE_NONCE_RE.test(opts.nonce)) {
    throw new Error(
      "@hyper/react: invalid CSP nonce. " +
        "Why: nonces with quotes or whitespace can inject HTML attributes. " +
        "Fix: pass a base64 / base64url / hex nonce token.",
    )
  }

  let didError = false
  const reportError = (err: unknown): void => {
    didError = true
    if (opts.onError !== undefined) opts.onError(err)
    else console.error("hyper/react: renderStream error", err)
  }

  try {
    const stream = await renderToReadableStream(element, {
      ...(opts.signal !== undefined && { signal: opts.signal }),
      onError: reportError,
      ...(opts.bootstrapScripts !== undefined && {
        bootstrapScripts: [...opts.bootstrapScripts],
      }),
      ...(opts.bootstrapModules !== undefined && {
        bootstrapModules: [...opts.bootstrapModules],
      }),
      ...(opts.bootstrapScriptContent !== undefined && {
        bootstrapScriptContent: opts.bootstrapScriptContent,
      }),
      ...(opts.nonce !== undefined && { nonce: opts.nonce }),
      ...(opts.identifierPrefix !== undefined && { identifierPrefix: opts.identifierPrefix }),
    })

    if (opts.waitForAllReady === true) {
      await stream.allReady
    }

    if (!didError && opts.status === undefined && opts.headers === undefined) {
      return new Response(stream, DEFAULT_HTML_INIT)
    }
    const status = didError && opts.status === undefined ? 500 : (opts.status ?? 200)
    return new Response(stream, { status, headers: buildHtmlHeaders(opts.headers) })
  } catch (err) {
    reportError(err)
    if (opts.onShellError !== undefined) {
      const custom = opts.onShellError(err)
      if (custom instanceof Response) return custom
      return new Response(custom, { status: 500, headers: buildHtmlHeaders(opts.headers) })
    }
    return new Response(DEFAULT_SHELL_ERROR_HTML, {
      status: 500,
      headers: buildHtmlHeaders(opts.headers),
    })
  }
}

/**
 * Render a React element to a static HTML `Response` via `renderToStaticMarkup`.
 * Useful for server-rendered pages, previews, and non-interactive HTML routes.
 */
export function renderHtml(element: ReactElement, opts: RenderHtmlOptions = {}): Response {
  const markup = renderToStaticMarkup(element)
  const needsDoctype = opts.doctype !== false && !startsWithDoctype(markup)
  const body = needsDoctype ? `<!doctype html>${markup}` : markup
  if (opts.status === undefined && opts.headers === undefined) {
    return new Response(body, DEFAULT_HTML_INIT)
  }
  return new Response(body, {
    status: opts.status ?? 200,
    headers: buildHtmlHeaders(opts.headers),
  })
}

/**
 * Render a React element to a plain HTML string via `renderToStaticMarkup`.
 * Ideal for React Email templates passed to Resend, Postmark, or Nodemailer.
 */
export function renderMarkup(element: ReactElement): string {
  return renderToStaticMarkup(element)
}

/**
 * Serialize JSON safely for embedding inside an HTML `<script>` tag.
 * Escapes `<`, `>`, `&`, U+2028, and U+2029 so untrusted strings cannot break out
 * via `</script>`, `<!--`, or JS line-terminator injection.
 */
export function serializeState(value: unknown): string {
  const json = JSON.stringify(value)
  if (json === undefined) return "null"
  return json.replace(UNSAFE_JSON_CHARS_RE, (ch) => JSON_ESCAPES[ch] ?? ch)
}

/**
 * Emit a complete `<script id="..." type="application/json">...</script>` tag
 * with strict `id`/`nonce` attribute validation and XSS-safe JSON escaping.
 */
export function hydrationScript(id: string, value: unknown, nonce?: string): string {
  if (!SAFE_HTML_ID_RE.test(id)) {
    throw new Error(
      `@hyper/react: invalid hydration script id "${id}". ` +
        "Why: unvalidated script IDs can break out of HTML attributes. " +
        'Fix: use an ASCII identifier matching /^[A-Za-z_][A-Za-z0-9_:-]*$/ (e.g. "__HYPER_DATA__").',
    )
  }
  if (nonce !== undefined && !SAFE_NONCE_RE.test(nonce)) {
    throw new Error(
      "@hyper/react: invalid CSP nonce. " +
        "Why: nonces with quotes or whitespace can inject HTML attributes. " +
        "Fix: pass a base64 / base64url / hex nonce token.",
    )
  }
  const nonceAttr = nonce !== undefined ? ` nonce="${nonce}"` : ""
  return `<script id="${id}" type="application/json"${nonceAttr}>${serializeState(value)}</script>`
}
