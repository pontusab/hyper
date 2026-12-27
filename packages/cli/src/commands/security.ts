/**
 * `hyper security [--check] [entry]` — static analysis of the booted app's
 * security posture.
 *
 * The command loads the app, introspects routes + plugins + config, and
 * prints a pass/warn/fail report. Exit code is 0 when no fails are
 * found, 1 otherwise. `--json` emits a machine-readable report for CI.
 */

import type { HyperApp, Route } from "@hyper/core"
import { type ParsedArgs, isJson } from "../args.ts"
import { resolveEntry } from "../entry.ts"
import { loadApp } from "../load-app.ts"
import { createUI, resolveMode } from "../ui/index.ts"

type Level = "pass" | "warn" | "fail"
interface Finding {
  readonly id: string
  readonly level: Level
  readonly message: string
  readonly why?: string
  readonly fix?: string
}

export async function runSecurity(args: ParsedArgs): Promise<number> {
  const mode = resolveMode(args.flags)
  const ui = createUI(mode)

  // Accept `hyper security [entry]`, `hyper security --check [entry]`, and `hyper security check [entry]`.
  const positionals = [...args.positional.filter((p) => p !== "check")]
  if (typeof args.flags.check === "string") {
    positionals.push(args.flags.check)
  }

  const entry = await resolveEntry(positionals)
  if (!entry) {
    if (isJson(args.flags)) console.log(JSON.stringify({ error: "no entry file found" }))
    else {
      ui.error("No entry file found", {
        detail: "Tried src/app.ts, app.ts, src/index.ts, index.ts",
        hint: `Run ${ui.err.cmd("hyper security src/app.ts")}.`,
      })
    }
    return 2
  }
  const app = await loadApp(entry)
  if (!app) {
    if (isJson(args.flags)) {
      console.log(JSON.stringify({ error: `no default/named 'app' export in ${entry}` }))
    } else {
      ui.error(`No default or named 'app' export found in ${entry}`)
    }
    return 2
  }

  const findings = await audit(app)
  const failed = findings.filter((f) => f.level === "fail")
  const warned = findings.filter((f) => f.level === "warn")
  const passed = findings.filter((f) => f.level === "pass")

  if (isJson(args.flags)) {
    console.log(JSON.stringify({ findings, ok: failed.length === 0 }, null, 2))
  } else {
    const s = ui.out
    for (const f of findings) {
      const badge =
        f.level === "pass"
          ? s.green(`${s.sym.ok} PASS`)
          : f.level === "warn"
            ? s.yellow(`${s.sym.warn} WARN`)
            : s.red(`${s.sym.fail} FAIL`)
      console.log(`  ${badge}  ${s.dim(f.id.padEnd(20))} ${f.message}`)
      if (f.why) console.log(`          ${" ".repeat(20)} ${s.dim("why:")} ${f.why}`)
      if (f.fix) console.log(`          ${" ".repeat(20)} ${s.dim("fix:")} ${f.fix}`)
    }
    console.log(
      `\n${s.dim("summary:")} ${s.green(`${passed.length} pass`)}, ${warned.length > 0 ? s.yellow(`${warned.length} warn`) : s.dim("0 warn")}, ${failed.length > 0 ? s.red(`${failed.length} fail`) : s.dim("0 fail")}`,
    )
  }
  return failed.length === 0 ? 0 : 1
}

export async function auditApp(app: HyperApp): Promise<readonly Finding[]> {
  return audit(app)
}

export type { Finding, Level }

async function audit(app: HyperApp): Promise<readonly Finding[]> {
  const out: Finding[] = []
  const cfg = app.config
  const security = cfg.security ?? {}

  push(out, "sec-headers", security.headers === true, "Security response headers enabled", {
    warn: "Security response headers (nosniff, frame-deny, COOP/CORP, HSTS) are off — the default. Fine behind an edge proxy that already sets them; otherwise enable them.",
    fix: "Use `security: STRICT_SECURITY` (or `security: { headers: true }`) unless a proxy in front already applies these headers.",
  })

  const bodyLimit = security.bodyLimitBytes ?? 1_048_576
  if (!(Number.isFinite(bodyLimit) && bodyLimit > 0)) {
    out.push({
      id: "sec-body-limit",
      level: "fail",
      message: `bodyLimitBytes is ${bodyLimit}`,
      why: "A non-finite or non-positive body limit disables request size protection and allows memory exhaustion DoS.",
      fix: "Set `security.bodyLimitBytes` to a finite positive number (default 1_048_576).",
    })
  } else if (bodyLimit < 8_192) {
    out.push({
      id: "sec-body-limit",
      level: "warn",
      message: `Body limit is only ${bodyLimit} bytes — genuine JSON payloads may 413.`,
      fix: "Raise to at least 8KB or rely on the 1MB default.",
    })
  } else if (bodyLimit > 50 * 1_048_576) {
    out.push({
      id: "sec-body-limit",
      level: "warn",
      message: `Body limit is ${bodyLimit} bytes (>50MB). Large bodies invite memory DoS.`,
      fix: "Keep to ≤50MB unless you deliberately accept large uploads. Prefer streaming.",
    })
  } else {
    out.push({ id: "sec-body-limit", level: "pass", message: `Body limit is ${bodyLimit} bytes` })
  }

  push(out, "sec-proto", security.rejectProtoKeys !== false, "Prototype-pollution guard enabled", {
    fail: "JSON bodies may contain `__proto__` / `constructor` / `prototype` keys.",
    fix: "Leave `security.rejectProtoKeys` on (default).",
  })
  const maxJsonDepth = security.maxJsonDepth ?? 64
  if (!(Number.isFinite(maxJsonDepth) && maxJsonDepth > 0)) {
    out.push({
      id: "sec-json-depth",
      level: "fail",
      message: `maxJsonDepth is ${maxJsonDepth}`,
      why: "Unbounded JSON nesting allows stack-overflow / CPU DoS from deeply nested payloads.",
      fix: "Set `security.maxJsonDepth` to a positive integer (default 64).",
    })
  } else {
    out.push({
      id: "sec-json-depth",
      level: "pass",
      message: `JSON nesting depth cap: ${maxJsonDepth}`,
    })
  }
  push(
    out,
    "sec-method-override",
    security.rejectMethodOverride === true,
    "Method-override guard enabled",
    {
      warn: "Method-override rejection is off — the default. Enable when an upstream proxy or legacy client may honor X-HTTP-Method-Override / _method.",
      fix: "Use `security: STRICT_SECURITY` (or `security: { rejectMethodOverride: true }`).",
    },
  )
  const timeout = security.requestTimeoutMs ?? 0
  if (!Number.isFinite(timeout) || timeout < 0) {
    out.push({
      id: "sec-timeout",
      level: "fail",
      message: `requestTimeoutMs is ${timeout}`,
      why: "Invalid requestTimeoutMs value.",
      fix: "Set `security.requestTimeoutMs` to a finite non-negative number (or use `STRICT_SECURITY` for 30_000ms).",
    })
  } else if (timeout === 0) {
    out.push({
      id: "sec-timeout",
      level: "warn",
      message: "Per-request handler timeout is off (0ms — relying on Bun's idle timeout)",
      fix: "Use `security: STRICT_SECURITY` (or set `security.requestTimeoutMs: 30_000`) to abort stalled async handlers.",
    })
  } else {
    out.push({ id: "sec-timeout", level: "pass", message: `Hard timeout: ${timeout}ms` })
  }

  // Plugin-based checks
  const plugins = cfg.plugins ?? []

  // Warn (not fail) on mutating session routes without CSRF, since bearer APIs may omit it.
  const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"])
  const sessionNoCsrf: string[] = []
  for (const r of app.routeList) {
    const tags = r.middlewareTags ?? []
    const hasSession = tags.includes("@hyper/session")
    const hasCsrfTag = tags.includes("@hyper/session:csrf")
    if (MUTATING.has(r.method) && hasSession && !hasCsrfTag) {
      sessionNoCsrf.push(`${r.method} ${r.path}`)
    }
  }
  if (sessionNoCsrf.length > 0) {
    out.push({
      id: "sec-csrf",
      level: "warn",
      message: `${sessionNoCsrf.length} mutating route(s) use session() without csrfGuard().`,
      why: "Cookie-authenticated mutating endpoints without CSRF double-submit are vulnerable to cross-site request forgery.",
      fix: `Chain csrfGuard() after session() on: ${sessionNoCsrf.slice(0, 3).join(", ")}${sessionNoCsrf.length > 3 ? ", ..." : ""}. Ignore if this endpoint uses bearer auth.`,
    })
  } else {
    const anySession = app.routeList.some((r) =>
      (r.middlewareTags ?? []).includes("@hyper/session"),
    )
    if (anySession) {
      out.push({
        id: "sec-csrf",
        level: "pass",
        message: "Every mutating session-backed route has csrfGuard().",
      })
    }
  }

  const AUTH = ["@hyper/auth", "@hyper/auth-jwt", "@hyper/api-key", "@hyper/basic-auth"]
  const openTools = app.routeList.filter(
    (r) =>
      r.meta.mcp !== undefined &&
      MUTATING.has(r.method) &&
      (r.meta as { auth?: unknown }).auth !== true &&
      !(r.middlewareTags ?? []).some((tag) => AUTH.includes(tag)),
  )
  if (openTools.length > 0) {
    out.push({
      id: "sec-mcp-auth",
      level: "warn",
      message: `${openTools.length} MCP tool(s) can change data without auth: ${openTools
        .slice(0, 3)
        .map((r) => `${r.method} ${r.path}`)
        .join(", ")}${openTools.length > 3 ? ", ..." : ""}`,
      why: "Any client that can reach the MCP server can call them.",
      fix: "Add auth middleware, or set `meta: { auth: true }` if yours isn't a Hyper component.",
    })
  }

  const hasAuthRl = plugins.some((p) => p.name === "@hyper/rate-limit:auth")
  const authRoutes = app.routeList.filter((r) => r.meta.authEndpoint === true)
  const unguardedAuth = hasAuthRl
    ? []
    : authRoutes.filter((r) => !(r.middlewareTags ?? []).includes("@hyper/rate-limit:auth"))
  if (unguardedAuth.length > 0) {
    out.push({
      id: "sec-auth-rate",
      level: "fail",
      message: `${unguardedAuth.length} route(s) marked authEndpoint but no auto-rate-limit plugin installed.`,
      why: "Auth endpoints unthrottled are trivially credential-stuffable.",
      fix: "Add `authRateLimit()` from @hyper/rate-limit (limit: 10, window: '1m' is a good default).",
    })
  } else if (authRoutes.length > 0) {
    out.push({
      id: "sec-auth-rate",
      level: "pass",
      message: `authRateLimit is guarding ${authRoutes.length} auth route(s)`,
    })
  }

  const longTimeouts = app.routeList.filter(
    (r: Route) =>
      Number.isFinite(timeout) &&
      timeout > 0 &&
      typeof r.meta.timeoutMs === "number" &&
      r.meta.timeoutMs > timeout,
  )
  if (longTimeouts.length > 0) {
    out.push({
      id: "sec-route-timeout",
      level: "warn",
      message: `${longTimeouts.length} route(s) have per-route timeoutMs > global requestTimeoutMs`,
      why: "Per-route timeouts longer than the global budget risk starving workers.",
      fix: "Lower the per-route timeout or raise the global budget.",
    })
  }

  const badRouteBodyLimits = app.routeList.filter(
    (r: Route) =>
      typeof r.meta.bodyLimitBytes === "number" &&
      !(Number.isFinite(r.meta.bodyLimitBytes) && r.meta.bodyLimitBytes > 0),
  )
  if (badRouteBodyLimits.length > 0) {
    out.push({
      id: "sec-route-body-limit",
      level: "fail",
      message: `${badRouteBodyLimits.length} route(s) have an invalid per-route bodyLimitBytes (non-finite or <= 0)`,
      why: "Disabling per-route body size limits exposes those endpoints to large-body memory exhaustion.",
      fix: "Set per-route `bodyLimitBytes` to a finite positive number.",
    })
  } else {
    const hugeRouteBodyLimits = app.routeList.filter(
      (r: Route) =>
        typeof r.meta.bodyLimitBytes === "number" && r.meta.bodyLimitBytes > 50 * 1_048_576,
    )
    if (hugeRouteBodyLimits.length > 0) {
      out.push({
        id: "sec-route-body-limit",
        level: "warn",
        message: `${hugeRouteBodyLimits.length} route(s) have per-route bodyLimitBytes > 50MB`,
        why: "Large per-route body caps invite memory DoS unless streamed.",
        fix: "Keep per-route `bodyLimitBytes` ≤ 50MB or stream uploads.",
      })
    }
  }

  return out
}

function push(
  out: Finding[],
  id: string,
  passed: boolean,
  message: string,
  onFail: { fail?: string; warn?: string; fix: string },
): void {
  if (passed) {
    out.push({ id, level: "pass", message })
    return
  }
  const why = onFail.fail ?? onFail.warn
  out.push({
    id,
    level: onFail.fail === undefined ? "warn" : "fail",
    message,
    ...(why !== undefined && { why }),
    fix: onFail.fix,
  })
}
