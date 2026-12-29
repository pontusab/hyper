import data from "./benchmark-data.json"
import reactData from "./react-benchmark-data.json"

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

export const BENCHMARK_CAPTION = `Measured ${data.date} on ${data.cpuModel} (${data.platform}), Bun ${data.bunVersion}, Node ${data.nodeVersion}, ${data.serverWorkers} server process, ${data.connections} connections, ${data.trials} shuffled trials × ${data.durationMs / 1000}s with thermal cooldowns (Plain text uses 16× HTTP/1.1 pipelining; JSON, Params + query, and JSON POST are non-pipelined).`

function toMarkdownTable(
  columns: readonly string[],
  rows: readonly (readonly string[])[],
  caption: string,
): string {
  const row = (cells: readonly string[]) => `| ${cells.join(" | ")} |`
  return [row(columns), row(columns.map(() => "---")), ...rows.map(row), "", caption].join("\n")
}

/** Markdown version for the `.md` pages and llms-full.txt. */
export function benchmarkMarkdown(): string {
  return toMarkdownTable(BENCHMARK_COLUMNS, BENCHMARK_ROWS, BENCHMARK_CAPTION)
}

export const REACT_BENCHMARK_COLUMNS = [
  "Framework",
  "Runtime",
  "Static SSR (req/s)",
  "Static p99 (ms)",
  "Streaming SSR (req/s)",
  "Stream p99 (ms)",
  "Post-load RSS (MB)",
] as const

/** Every published React 19 SSR result, sorted by Streaming SSR throughput. */
export const REACT_BENCHMARK_ROWS: readonly (readonly string[])[] = [...reactData.results]
  .sort((a, b) => b.streamingSsr.rps - a.streamingSsr.rps)
  .map((r) => [
    r.name,
    r.runtime,
    int(r.staticSsr.rps),
    r.staticSsr.p99Ms.toFixed(3),
    int(r.streamingSsr.rps),
    r.streamingSsr.p99Ms.toFixed(3),
    r.rssMb.toFixed(1),
  ])

const reactHtmlBytes = reactData.results[0]?.staticSsr.bytes ?? 0

export const REACT_BENCHMARK_CAPTION = `Measured ${reactData.generatedAt.slice(0, 10)} on ${reactData.hardware}, React ${reactData.reactVersion}, Bun ${reactData.bunVersion}, Node ${reactData.nodeVersion}, NODE_ENV=${reactData.methodology.nodeEnv}, ${reactData.methodology.connections} keep-alive connections, ${reactData.methodology.trials} shuffled trials × ${reactData.methodology.durationMs / 1000}s (${int(reactHtmlBytes)} B byte-for-byte identical HTML across all ${reactData.results.length} frameworks).`

/** Markdown version of the React 19 SSR table for `.md` pages and llms-full.txt. */
export function reactBenchmarkMarkdown(): string {
  return toMarkdownTable(REACT_BENCHMARK_COLUMNS, REACT_BENCHMARK_ROWS, REACT_BENCHMARK_CAPTION)
}
