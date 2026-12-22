import { BENCHMARK_CAPTION, BENCHMARK_COLUMNS, BENCHMARK_ROWS } from "@/lib/benchmark-table"

export function BenchmarkTable() {
  return (
    <>
      <div className="my-6 overflow-x-auto border border-white/6">
        <table>
          <thead>
            <tr>
              {BENCHMARK_COLUMNS.map((column) => (
                <th key={column} scope="col">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {BENCHMARK_ROWS.map((row) => (
              <tr key={row[0]}>
                {row.map((cell, i) => (
                  <td key={BENCHMARK_COLUMNS[i]}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>{BENCHMARK_CAPTION}</p>
    </>
  )
}
