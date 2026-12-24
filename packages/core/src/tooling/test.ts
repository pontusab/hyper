/**
 * Immutable test cloning (`testApp(api, overrides)`) for isolated env, context, and plugin overrides.
 */

import { app } from "../runtime/app.ts"
import type { HyperPlugin } from "../runtime/plugins.ts"
import { type DecorateFactory, type DeriveFactory, decorate, derive } from "../schema/context.ts"
import { ENV_PLUGIN_NAME, defineEnv } from "../schema/env.ts"
import { type AppContext, type AppLike, type HyperApp, resolveApp } from "../types.ts"

export interface TestOverrides {
  /** Override values merged onto the app's env source (never mutates `process.env`). */
  readonly env?: Record<string, string | undefined>
  /** Additional static context factories layered after existing `decorate()` plugins. */
  readonly decorate?: DecorateFactory | readonly DecorateFactory[]
  /** Additional per-request derive factories layered after existing `derive()` plugins. */
  readonly derive?: DeriveFactory | readonly DeriveFactory[]
  /** Skip, replace, or append plugins by name on the cloned test app. */
  readonly plugins?: {
    readonly skip?: readonly string[]
    readonly replace?: Readonly<Record<string, HyperPlugin>>
    readonly add?: readonly HyperPlugin[]
  }
}

/**
 * Create an isolated `HyperApp` clone with scoped env, context, or plugin overrides.
 *
 * @example
 * ```ts
 * await using isolated = testApp(api, { env: { API_KEY: "test" }, decorate: () => ({ db: fakeDb }) })
 * ```
 */
export function testApp(api: AppLike, overrides: TestOverrides = {}): HyperApp {
  const base = resolveApp(api).config
  let plugins: HyperPlugin[] = [...(base.plugins ?? [])]

  if (overrides.plugins) {
    const { skip = [], replace = {}, add = [] } = overrides.plugins
    plugins = plugins
      .filter((p) => !skip.includes(p.name))
      .map((p) => replace[p.name] ?? p)
      .concat(add)
  }

  if (overrides.env !== undefined) {
    const envIdx = plugins.findIndex((p) => p.name === ENV_PLUGIN_NAME)
    if (envIdx >= 0) {
      const existing = plugins[envIdx]!.envConfig
      plugins[envIdx] = defineEnv({
        ...existing,
        source: { ...(existing?.source ?? process.env), ...overrides.env },
      })
    } else {
      plugins.unshift(defineEnv({ source: { ...process.env, ...overrides.env } }))
    }
  }

  for (const factory of toArray(overrides.decorate)) {
    plugins.push(decorate(factory as DecorateFactory<unknown, object>))
  }
  for (const factory of toArray(overrides.derive)) {
    plugins.push(derive(factory as DeriveFactory<unknown, AppContext, object>))
  }

  return app({ ...base, plugins })
}

const toArray = <T>(x: T | readonly T[] | undefined): readonly T[] =>
  x === undefined ? [] : Array.isArray(x) ? (x as readonly T[]) : [x as T]
