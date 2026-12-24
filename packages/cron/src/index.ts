/**
 * @hyper/cron — zero-dependency cron scheduler & Hyper plugin.
 *
 * Supports:
 *   - Standard 5-field (`min hour dom mon dow`) and 6-field (`sec min hour dom mon dow`)
 *     expressions with ranges, steps, lists, and month/weekday names (`MON-FRI`, `JAN`)
 *   - Shorthand aliases: `@yearly`, `@monthly`, `@weekly`, `@daily`, `@hourly`,
 *     and `@every <duration>` (`500ms`, `30s`, `5m`, `1h`)
 *   - Pre-compiled BigInt / 32-bit bitmask tables for microsecond next-run calculation
 *   - Daylight saving: a job at a fixed time inside the skipped hour runs right after it,
 *     and one inside the repeated hour runs once
 *   - Overlap prevention (`preventOverlap: true`), timezone support, manual `.trigger()`,
 *     `unref: true` by default so timers never block graceful process exit
 */

import type { HyperPlugin } from "@hyper/core"
import {
  type CronJob,
  type CronJobConfig,
  type CronJobStats,
  type CronRegistry,
  createCron,
  createCronRegistry,
  validateJobConfig,
} from "./job.ts"
import { type CronSchedule, parseCron } from "./schedule.ts"

export type { CronJob, CronJobConfig, CronJobStats, CronRegistry, CronSchedule }
export { createCron, parseCron }

declare module "@hyper/core" {
  interface AppContext {
    readonly cron?: CronRegistry
  }
}

/**
 * Hyper plugin that registers and starts one or more cron jobs at boot,
 * exposing `ctx.cron` for status inspection, manual triggering, and isolated shutdown.
 */
export function cron(jobs: CronJobConfig | readonly CronJobConfig[]): HyperPlugin {
  const configs = Array.isArray(jobs) ? [...jobs] : [jobs]
  const seen = new Set<string>()

  for (let i = 0; i < configs.length; i++) {
    const cfg = configs[i]!
    if (seen.has(cfg.name)) {
      throw new Error(`@hyper/cron: duplicate job name "${cfg.name}".`)
    }
    seen.add(cfg.name)
    validateJobConfig(cfg)
  }

  return {
    name: "@hyper/cron",
    context() {
      const registry = createCronRegistry(configs)
      for (let i = 0; i < configs.length; i++) {
        const cfg = configs[i]!
        if (cfg.autoStart !== false) {
          registry.get(cfg.name)!.start()
        }
      }
      return { cron: registry }
    },
  }
}
