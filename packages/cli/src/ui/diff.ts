/**
 * Real LCS-based unified hunk diff.
 *
 * Replaces naive index-by-index comparison so inserting or deleting a line
 * produces clean, readable unified hunks (`@@ -a,b +c,d @@`) with context.
 * Falls back to a trimmed prefix/suffix diff on very large files (>2500 lines)
 * to stay fast and memory-bounded.
 */

import { type Styler, sanitizeTerminal } from "./ansi.ts"

export interface DiffOp {
  readonly kind: "equal" | "remove" | "add"
  readonly line: string
  readonly oldLine: number
  readonly newLine: number
}

export interface DiffHunk {
  readonly oldStart: number
  readonly oldCount: number
  readonly newStart: number
  readonly newCount: number
  readonly ops: readonly DiffOp[]
}

export interface DiffResult {
  readonly hunks: readonly DiffHunk[]
  readonly additions: number
  readonly deletions: number
}

export function computeDiff(expected: string, actual: string, context = 3): DiffResult {
  const a = expected.split("\n")
  const b = actual.split("\n")

  // Trim identical prefix & suffix first — huge speedup on real source files.
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start++

  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--
    endB--
  }

  const ops: DiffOp[] = []
  for (let i = 0; i < start; i++) {
    ops.push({ kind: "equal", line: a[i]!, oldLine: i + 1, newLine: i + 1 })
  }

  const midA = a.slice(start, endA)
  const midB = b.slice(start, endB)

  let additions = 0
  let deletions = 0

  if (midA.length * midB.length <= 2_500_000) {
    // Standard DP LCS over the changed middle window.
    const n = midA.length
    const m = midB.length
    const dp = new Int32Array((n + 1) * (m + 1))
    const stride = m + 1

    for (let i = n - 1; i >= 0; i--) {
      const row = i * stride
      const nextRow = (i + 1) * stride
      const ai = midA[i]!
      for (let j = m - 1; j >= 0; j--) {
        if (ai === midB[j]) {
          dp[row + j] = dp[nextRow + j + 1]! + 1
        } else {
          const down = dp[nextRow + j]!
          const right = dp[row + j + 1]!
          dp[row + j] = down >= right ? down : right
        }
      }
    }

    let i = 0
    let j = 0
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({
          kind: "equal",
          line: midA[i]!,
          oldLine: start + i + 1,
          newLine: start + j + 1,
        })
        i++
        j++
      } else if (dp[(i + 1) * stride + j]! >= dp[i * stride + j + 1]!) {
        ops.push({
          kind: "remove",
          line: midA[i]!,
          oldLine: start + i + 1,
          newLine: start + j + 1,
        })
        deletions++
        i++
      } else {
        ops.push({
          kind: "add",
          line: midB[j]!,
          oldLine: start + i + 1,
          newLine: start + j + 1,
        })
        additions++
        j++
      }
    }
    while (i < n) {
      ops.push({ kind: "remove", line: midA[i]!, oldLine: start + i + 1, newLine: start + m + 1 })
      deletions++
      i++
    }
    while (j < m) {
      ops.push({ kind: "add", line: midB[j]!, oldLine: start + n + 1, newLine: start + j + 1 })
      additions++
      j++
    }
  } else {
    // Very large window fallback: emit removed block then added block.
    for (let i = 0; i < midA.length; i++) {
      ops.push({ kind: "remove", line: midA[i]!, oldLine: start + i + 1, newLine: start + 1 })
      deletions++
    }
    for (let j = 0; j < midB.length; j++) {
      ops.push({
        kind: "add",
        line: midB[j]!,
        oldLine: start + midA.length + 1,
        newLine: start + j + 1,
      })
      additions++
    }
  }

  for (let k = 0; k < a.length - endA; k++) {
    ops.push({
      kind: "equal",
      line: a[endA + k]!,
      oldLine: endA + k + 1,
      newLine: endB + k + 1,
    })
  }

  // Group into hunks with `context` surrounding unchanged lines.
  const changedIdx: number[] = []
  for (let k = 0; k < ops.length; k++) {
    if (ops[k]!.kind !== "equal") changedIdx.push(k)
  }
  if (changedIdx.length === 0) return { hunks: [], additions: 0, deletions: 0 }

  const hunks: DiffHunk[] = []
  let rangeStart = Math.max(0, changedIdx[0]! - context)
  let rangeEnd = Math.min(ops.length - 1, changedIdx[0]! + context)

  const flush = (s: number, e: number): void => {
    const slice = ops.slice(s, e + 1)
    let oldCount = 0
    let newCount = 0
    for (const op of slice) {
      if (op.kind !== "add") oldCount++
      if (op.kind !== "remove") newCount++
    }
    hunks.push({
      oldStart: slice[0]!.oldLine,
      oldCount,
      newStart: slice[0]!.newLine,
      newCount,
      ops: slice,
    })
  }

  for (let c = 1; c < changedIdx.length; c++) {
    const idx = changedIdx[c]!
    const nextStart = Math.max(0, idx - context)
    if (nextStart <= rangeEnd + 1) {
      rangeEnd = Math.min(ops.length - 1, idx + context)
    } else {
      flush(rangeStart, rangeEnd)
      rangeStart = nextStart
      rangeEnd = Math.min(ops.length - 1, idx + context)
    }
  }
  flush(rangeStart, rangeEnd)

  return { hunks, additions, deletions }
}

export function formatDiffHunks(diff: DiffResult, s: Styler, maxLines = 60): readonly string[] {
  const out: string[] = []
  let printed = 0
  let omitted = 0

  for (const h of diff.hunks) {
    if (printed >= maxLines) {
      omitted += h.ops.length
      continue
    }
    out.push(s.cyan(`@@ -${h.oldStart},${h.oldCount} +${h.newStart},${h.newCount} @@`))
    for (const op of h.ops) {
      if (printed >= maxLines) {
        omitted++
        continue
      }
      printed++
      const safeLine = sanitizeTerminal(op.line)
      if (op.kind === "remove") out.push(s.red(`- ${safeLine}`))
      else if (op.kind === "add") out.push(s.green(`+ ${safeLine}`))
      else out.push(s.dim(`  ${safeLine}`))
    }
  }
  if (omitted > 0) {
    out.push(s.dim(`… (${omitted} more line(s) omitted; pass --full to show all)`))
  }
  return out
}
