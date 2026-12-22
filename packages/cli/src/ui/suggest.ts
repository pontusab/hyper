/**
 * Lightweight fuzzy suggestion helper ("Did you mean ...?") using Levenshtein
 * distance plus prefix/substring bonuses. Zero dependencies.
 */

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (a.length === 0) return b.length
  if (b.length === 0) return a.length

  const prev = new Int32Array(b.length + 1)
  const curr = new Int32Array(b.length + 1)
  for (let j = 0; j <= b.length; j++) prev[j] = j

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i
    const ca = a.charCodeAt(i - 1)
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1
      const del = prev[j]! + 1
      const ins = curr[j - 1]! + 1
      const sub = prev[j - 1]! + cost
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub
    }
    prev.set(curr)
  }
  return prev[b.length]!
}

/** Return up to `limit` close matches for `input` from `candidates`. */
export function suggest(
  input: string,
  candidates: readonly string[],
  limit = 3,
): readonly string[] {
  const needle = input.toLowerCase().trim()
  if (!needle) return []

  const scored: { value: string; score: number }[] = []
  const maxDist = Math.max(2, Math.floor(needle.length * 0.45))

  for (const c of candidates) {
    const lc = c.toLowerCase()
    if (lc === needle) return [c]
    if (lc.startsWith(needle) || needle.startsWith(lc)) {
      scored.push({ value: c, score: 0.5 + Math.abs(lc.length - needle.length) * 0.1 })
      continue
    }
    if (lc.includes(needle) || needle.includes(lc)) {
      scored.push({ value: c, score: 1 + Math.abs(lc.length - needle.length) * 0.1 })
      continue
    }
    const d = levenshtein(needle, lc)
    if (d <= maxDist) {
      scored.push({ value: c, score: d + 0.5 })
    }
  }

  scored.sort((a, b) => a.score - b.score || a.value.localeCompare(b.value))
  return scored.slice(0, limit).map((s) => s.value)
}
