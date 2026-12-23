"use client"

import { Moon, Sun } from "lucide-react"
import { useEffect, useState } from "react"

export type Theme = "dark" | "light"

export const THEME_STORAGE_KEY = "hyper:theme"

function applyTheme(theme: Theme) {
  const root = document.documentElement
  root.dataset.theme = theme
  root.classList.toggle("dark", theme === "dark")
  root.classList.toggle("light", theme === "light")
}

export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>("dark")

  useEffect(() => {
    const initial: Theme = document.documentElement.dataset.theme === "light" ? "light" : "dark"
    setTheme(initial)

    const onStorage = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return
      const next: Theme = event.newValue === "light" ? "light" : "dark"
      setTheme(next)
      applyTheme(next)
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [])

  const selectTheme = (next: Theme) => {
    setTheme(next)
    applyTheme(next)
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next)
    } catch {
      // localStorage may be unavailable in restricted contexts
    }
  }

  return (
    <div
      role="group"
      aria-label="Color theme"
      className="theme-switch inline-flex items-center border border-white/10 bg-bg-deep p-0.5 font-mono text-[11px]"
    >
      <button
        type="button"
        aria-pressed={theme === "dark"}
        onClick={() => selectTheme("dark")}
        className={`inline-flex cursor-pointer items-center gap-1.5 px-2.5 py-1 transition-colors ${
          theme === "dark" ? "theme-switch-active" : "text-zinc-500 hover:text-white"
        }`}
      >
        <Moon className="h-3 w-3" aria-hidden="true" />
        <span>Dark</span>
      </button>
      <button
        type="button"
        aria-pressed={theme === "light"}
        onClick={() => selectTheme("light")}
        className={`inline-flex cursor-pointer items-center gap-1.5 px-2.5 py-1 transition-colors ${
          theme === "light" ? "theme-switch-active" : "text-zinc-500 hover:text-white"
        }`}
      >
        <Sun className="h-3 w-3" aria-hidden="true" />
        <span>Light</span>
      </button>
    </div>
  )
}
