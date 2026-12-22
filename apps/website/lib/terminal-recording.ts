/** Format written by `scripts/record-terminal.ts` and replayed by `components/terminal.tsx`. */

/** A run of cells sharing one style. Colors are a hex string or an xterm palette index. */
export interface Span {
  readonly t: string
  readonly f?: string | number
  readonly b?: string | number
  /** Bold, dim, underline, inverse. */
  readonly s?: 1
  readonly d?: 1
  readonly u?: 1
  readonly i?: 1
}

export interface Frame {
  readonly at: number
  /** Scrollback plus the visible screen. */
  readonly rows: number
  /** Null while the program hides the cursor. */
  readonly cursor: readonly [row: number, column: number] | null
  /** Only the lines that changed since the previous frame. */
  readonly lines: readonly (readonly [index: number, spans: readonly Span[]])[]
}

export interface Chapter {
  readonly name: string
  readonly frame: number
}

export interface Recording {
  readonly cols: number
  readonly rows: number
  readonly chapters: readonly Chapter[]
  readonly frames: readonly Frame[]
}
