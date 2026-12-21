"use client"

import { Bot, User } from "lucide-react"
import { createContext, type ReactNode, useCallback, useContext, useEffect, useState } from "react"

export type Audience = "human" | "agent"

const STORAGE_KEY = "hyper:audience"

interface AudienceContextValue {
  readonly audience: Audience
  readonly setAudience: (next: Audience) => void
  readonly hydrated: boolean
}

const AudienceContext = createContext<AudienceContextValue>({
  audience: "human",
  setAudience: () => {},
  hydrated: false,
})

function readStoredAudience(): Audience {
  if (typeof window === "undefined") return "human"
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY)
    return saved === "agent" ? "agent" : "human"
  } catch {
    return "human"
  }
}

export function AudienceProvider({ children }: { readonly children: ReactNode }) {
  const [audience, setAudienceState] = useState<Audience>("human")
  const [hydrated, setHydrated] = useState(false)

  useEffect(() => {
    setAudienceState(readStoredAudience())
    setHydrated(true)

    const onStorage = (e: StorageEvent) => {
      if (e.key === STORAGE_KEY) {
        setAudienceState(e.newValue === "agent" ? "agent" : "human")
      }
    }
    window.addEventListener("storage", onStorage)
    return () => window.removeEventListener("storage", onStorage)
  }, [])

  const setAudience = useCallback((next: Audience) => {
    setAudienceState(next)
    try {
      window.localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // localStorage may be blocked in restricted contexts
    }
  }, [])

  return (
    <AudienceContext.Provider value={{ audience, setAudience, hydrated }}>
      {children}
    </AudienceContext.Provider>
  )
}

export function useAudience(): AudienceContextValue {
  return useContext(AudienceContext)
}

export function AudienceToggle({
  size = "sm",
  className = "",
}: {
  readonly size?: "sm" | "md"
  readonly className?: string
}) {
  const { audience, setAudience } = useAudience()
  const pad = size === "sm" ? "px-2.5 py-1 text-[11px]" : "px-3 py-1.5 text-xs"
  const iconSize = size === "sm" ? "h-3 w-3" : "h-3.5 w-3.5"

  return (
    <div
      role="group"
      aria-label="Documentation audience"
      className={`inline-flex items-center border border-white/10 bg-black p-0.5 font-mono ${className}`}
    >
      <button
        type="button"
        aria-pressed={audience === "human"}
        onClick={() => setAudience("human")}
        className={`inline-flex cursor-pointer items-center gap-1.5 transition-colors ${pad} ${
          audience === "human" ? "metal-tab-active text-white" : "text-zinc-400 hover:text-white"
        }`}
      >
        <User className={iconSize} />
        <span>Human</span>
      </button>
      <button
        type="button"
        aria-pressed={audience === "agent"}
        onClick={() => setAudience("agent")}
        className={`inline-flex cursor-pointer items-center gap-1.5 transition-colors ${pad} ${
          audience === "agent" ? "metal-tab-active text-white" : "text-zinc-400 hover:text-white"
        }`}
      >
        <Bot className={iconSize} />
        <span>Agent</span>
      </button>
    </div>
  )
}
