import {
  BENCHMARK_CAPTION,
  BENCHMARK_COLUMNS,
  BENCHMARK_ROWS,
  REACT_BENCHMARK_CAPTION,
  REACT_BENCHMARK_COLUMNS,
  REACT_BENCHMARK_ROWS,
} from "@/lib/benchmark-table"

function DataTable({
  columns,
  rows,
  caption,
}: {
  readonly columns: readonly string[]
  readonly rows: readonly (readonly string[])[]
  readonly caption: string
}) {
  return (
    <>
      <div className="my-6 overflow-x-auto border border-white/6">
        <table>
          <thead>
            <tr>
              {columns.map((column) => (
                <th key={column} scope="col">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row[0]}>
                {row.map((cell, i) => (
                  <td key={columns[i]}>{cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>{caption}</p>
    </>
  )
}

export function BenchmarkTable() {
  return <DataTable columns={BENCHMARK_COLUMNS} rows={BENCHMARK_ROWS} caption={BENCHMARK_CAPTION} />
}

export function ReactBenchmarkTable() {
  return (
    <DataTable
      columns={REACT_BENCHMARK_COLUMNS}
      rows={REACT_BENCHMARK_ROWS}
      caption={REACT_BENCHMARK_CAPTION}
    />
  )
}
