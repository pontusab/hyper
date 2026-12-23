import rawData from "./package-perf.json"
import type { PackagePerf } from "../../../tools/registry-types"

export interface PackagePerfMeta {
  readonly date: string
  readonly bunVersion: string
  readonly platform: string
  readonly cpuModel: string
  readonly iterations: number
  readonly rounds: number
  readonly coreBaseline: {
    readonly p50Us: number
    readonly rps: number
    readonly minKb: number
    readonly gzipKb: number
  }
}

interface PackagePerfSnapshot extends PackagePerfMeta {
  readonly packages: Readonly<Record<string, PackagePerf>>
}

const snapshot = rawData as PackagePerfSnapshot

export const PACKAGE_PERF_META: PackagePerfMeta = {
  date: snapshot.date,
  bunVersion: snapshot.bunVersion,
  platform: snapshot.platform,
  cpuModel: snapshot.cpuModel,
  iterations: snapshot.iterations,
  rounds: snapshot.rounds,
  coreBaseline: snapshot.coreBaseline,
}

export const PACKAGE_PERF_BY_NAME: Readonly<Record<string, PackagePerf>> = snapshot.packages

export function getPackagePerf(name: string): PackagePerf | null {
  return snapshot.packages[name] ?? null
}
