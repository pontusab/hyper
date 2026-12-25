// The header wordmark must be portable without a font or website stylesheet.
import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"

test("white and ink wordmarks share one outlined, font-independent silhouette", async () => {
  const white = await readFile(
    new URL("../public/brand/hyper-wordmark.svg", import.meta.url),
    "utf8",
  )
  const ink = await readFile(
    new URL("../public/brand/hyper-wordmark-ink.svg", import.meta.url),
    "utf8",
  )
  expect(white).toContain("<path")
  expect(white).not.toContain("<text")
  expect(ink).toContain('fill="#181715"')
  expect(white.replace('fill="#fff"', 'fill="#181715"')).toBe(ink)
})
