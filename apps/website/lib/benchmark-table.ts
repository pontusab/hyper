import data from "./benchmark-data.json"

export const BENCHMARK_COLUMNS = [
  "Framework",
  "Runtime",
  "Plain text (req/s)",
  "JSON (req/s)",
  "Params + query (req/s)",
  "JSON POST (req/s)",
  "Memory (MB)",
  "Bundle (KB)",
] as const

const int = (n: number) => n.toLocaleString("en-US")

/** Every published result, sorted by JSON throughput. */
export const BENCHMARK_ROWS: readonly (readonly string[])[] = [...data.results]
  .sort((a, b) => b.jsonRps - a.jsonRps)
  .map((r) => [
    r.name,
    r.runtime,
    int(r.plaintextRps),
    int(r.jsonRps),
    int(r.paramsQueryRps),
    int(r.jsonPostRps),
    String(r.memoryMb),
    r.bundleKb === null ? "n/a" : String(r.bundleKb),
  ])

export const BENCHMARK_CAPTION = `Measured ${data.date} on ${data.cpuModel} (${data.platform}), Bun ${data.bunVersion}, Node ${data.nodeVersion}, ${data.serverWorkers} server process, ${data.connections} connections, ${data.durationMs / 1000}s per run. Hyper runs in minimal mode (response headers, method-override guard, HSTS, and request timeouts disabled to match frameworks without built-in security headers).`

/** Markdown version for the `.md` pages and llms-full.txt. */
export function benchmarkMarkdown(): string {
  const row = (cells: readonly string[]) => `| ${cells.join(" | ")} |`
  return [
    row(BENCHMARK_COLUMNS),
    row(BENCHMARK_COLUMNS.map(() => "---")),
    ...BENCHMARK_ROWS.map(row),
    "",
    BENCHMARK_CAPTION,
  ].join("\n")
}
