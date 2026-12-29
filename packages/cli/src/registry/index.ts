/** Public surface for the registry client + applier. */

export { applyComponents, compareVersions, readLocalFile, resolveDeps, sha256 } from "./apply.ts"
export type { ApplyConflict, ApplyOptions, ApplyOutcome } from "./apply.ts"
export { createRegistryClient, RegistryError } from "./client.ts"
export type { RegistryClient, RegistryClientOptions } from "./client.ts"
export {
  collectOwnedPaths,
  executeFileRemovals,
  findUntrackedComponentFiles,
  planFileRemovals,
  pruneEmptyDirs,
  unlinkPlannedRemovals,
} from "./ownership.ts"
export type {
  PlannedRemoval,
  RemovalCandidate,
  RemovalConflict,
  RemovalPlan,
  UnsafeManagedPath,
  UntrackedComponentFiles,
} from "./ownership.ts"
export {
  formatBunAddCommand,
  formatShellPeerSpec,
  handlePeerDepsInstall,
  isValidPeerDep,
  partitionPeerDeps,
  printEnvVarChanges,
  readInstalledPackageNames,
  runBunAdd,
} from "./peers.ts"
export type { PartitionedPeerDeps, PrintEnvVarOptions, PromptPeerInstallOptions } from "./peers.ts"
export {
  isDeniedControlPath,
  normalizeProjectRelPath,
  resolveProjectPath,
  resolveSafeProjectPath,
  resolveTarget,
  rewriteFile,
} from "./rewrite.ts"
export { SNAPSHOT_COMPONENTS, SNAPSHOT_INDEX } from "./snapshot.ts"
export type { RegistryComponent, RegistryFile, RegistryIndex, RegistryIndexEntry } from "./types.ts"
