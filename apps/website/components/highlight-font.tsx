"use client"

import { useEffect } from "react"

/**
 * Loads the 805 KB syntax-highlighting font once the page has finished loading, so it
 * does not compete with first paint. Code renders in the regular mono font until then.
 */
export function HighlightFont() {
  useEffect(() => {
    let cancelled = false
    const load = async () => {
      try {
        await document.fonts.load("1em GeistMonoHighlight")
        if (!cancelled) document.documentElement.dataset.highlight = "ready"
      } catch {
        // Code stays readable in the regular mono font.
      }
    }

    // `load` can fire before the first paint on fast connections, so also wait two frames.
    const loadAfterPaint = () => {
      requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(load, 0)))
    }

    if (document.readyState === "complete") loadAfterPaint()
    else window.addEventListener("load", loadAfterPaint, { once: true })
    return () => {
      cancelled = true
      window.removeEventListener("load", loadAfterPaint)
    }
  }, [])

  return null
}
