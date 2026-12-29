/** Public surface for `hyper.config.json` + `hyper.lock.json` IO. */

export type { HyperConfig, HyperLock, HyperRuntime, LockedComponent, LockedFile } from "./types.ts"
export {
  CONFIG_FILENAME,
  DEFAULT_ALIAS,
  DEFAULT_BASE_DIR,
  DEFAULT_CONFIG,
  DEFAULT_REGISTRY_URL,
  HYPER_RUNTIMES,
  LOCK_FILENAME,
  SCHEMA_URL,
} from "./types.ts"
export {
  configExists,
  configPath,
  defaultConfig,
  emptyLock,
  lockPath,
  readConfig,
  readLock,
  writeConfig,
  writeLock,
} from "./io.ts"
export {
  ensureDomLibs,
  parseJsonc,
  patchTsConfig,
  readTsConfig,
  upsertAlias,
  writeTsConfig,
} from "./tsconfig.ts"
export type { TsConfig } from "./tsconfig.ts"
