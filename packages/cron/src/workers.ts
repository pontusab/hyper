/**
 * Hyper cron jobs on Cloudflare Workers, where Cron Triggers call the Worker instead of a timer.
 *
 *   import { scheduled } from "@hyper/cron/workers"
 *   export default { ...workers(app), scheduled: scheduled(jobs) }
 *
 * List the same expressions under `[triggers] crons` in `wrangler.toml`.
 */

import type { CronJobConfig } from "./job.ts"
import { parseCron } from "./schedule.ts"

export type ScheduledJob = Pick<CronJobConfig, "name" | "schedule" | "run" | "onError">

/** Runs the jobs whose `schedule` is the trigger that fired. Rejects when one fails, so Cloudflare shows it. */
export function scheduled(
  jobs: readonly ScheduledJob[],
): (controller: { readonly cron: string }) => Promise<void> {
  for (const job of jobs) assertSupported(job)

  return async ({ cron }) => {
    const due = jobs.filter((job) => job.schedule === cron)
    if (due.length === 0) {
      throw new Error(`@hyper/cron: no job has the schedule "${cron}" from wrangler.toml.`)
    }
    const results = await Promise.allSettled(due.map(runJob))
    const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason as unknown] : []))
    if (errors.length > 0) throw new AggregateError(errors, `@hyper/cron: "${cron}" failed.`)
  }
}

async function runJob({ name, run, onError }: ScheduledJob): Promise<void> {
  try {
    await run()
  } catch (error) {
    await onError?.(error, name)
    throw error
  }
}

/** Refuses what Cloudflare rejects or, worse, runs at another time. */
function assertSupported({ name, schedule }: ScheduledJob): void {
  parseCron(schedule)
  const fields = schedule.split(" ")
  const problem =
    fields.length !== 5
      ? "Cron Triggers need five fields, without seconds or aliases such as @daily"
      : /\d/.test(fields[4]!)
        ? "Cloudflare counts weekdays from 1 = Sunday, so use names such as MON or MON-FRI"
        : undefined
  if (problem !== undefined) {
    throw new Error(`@hyper/cron: job "${name}" can't use "${schedule}" on Workers. ${problem}.`)
  }
}
