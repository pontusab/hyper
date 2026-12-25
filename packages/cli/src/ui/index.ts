/** Public terminal UI primitives, ANSI helpers, diffing, and category metadata for `@usehyper/cli`. */

export {
  type Styler,
  createStyler,
  formatBytes,
  formatDuration,
  formatNumber,
  padEndAnsi,
  padStartAnsi,
  sanitizeTerminal,
  shortHint,
  stripAnsi,
  terminalWidth,
  truncateAnsi,
  truncatePlain,
  visibleWidth,
} from "./ansi.ts"
export {
  CATEGORY_ORDER,
  type ComponentCategory,
  INIT_ADDON_PICKS,
  categoryOf,
} from "./categories.ts"
export {
  type DiffHunk,
  type DiffOp,
  type DiffResult,
  computeDiff,
  formatDiffHunks,
} from "./diff.ts"
export { type CliMode, detectAgent, detectCI, resolveMode } from "./mode.ts"
export {
  CANCEL,
  type ConfirmPromptOptions,
  type MultiSelectPromptOptions,
  type PromptResult,
  type SelectOption,
  type SelectPromptOptions,
  type SpinnerHandle,
  type TextPromptOptions,
  type UI,
  createUI,
  isCancel,
} from "./prompts.ts"
export { levenshtein, suggest } from "./suggest.ts"
