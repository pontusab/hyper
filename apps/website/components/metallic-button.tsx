"use client"

import Link from "next/link"
import { type ReactNode, useEffect, useRef } from "react"
import { type DrawMetal, registerMetalSurface } from "./metal-gpu"

interface MetallicButtonProps {
  readonly href: string
  readonly variant?: "primary" | "secondary"
  readonly className?: string
  readonly children: ReactNode
}

export function MetallicButton({
  href,
  variant = "secondary",
  className = "",
  children,
}: MetallicButtonProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    const host = canvas?.parentElement
    if (!canvas || !host) return

    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)")
    const light = { x: 0.5, y: 0.5, proximity: 0, press: 0 }
    const target = { ...light }
    let draw: DrawMetal | undefined
    let visible = false
    let raf = 0
    let last = 0
    let discharge = -Infinity

    function invalidate() {
      if (visible && !raf) raf = requestAnimationFrame(render)
    }

    const render = (now: number) => {
      raf = 0
      if (!visible) return
      const dt = Math.min(32, now - last)
      last = now
      const pulse = reduced.matches ? 1 : Math.min(1, Math.max(0, now - discharge) / 340)
      for (const key of ["x", "y", "proximity", "press"] as const) {
        const delta = target[key] - light[key]
        if (reduced.matches || Math.abs(delta) < 0.001) {
          light[key] = target[key]
        } else {
          light[key] += delta * (1 - Math.exp(-dt / (key === "press" ? 32 : 85)))
          invalidate()
        }
      }
      if (pulse < 1) invalidate()

      // The lip of the engraved lettering catches the same light as the face.
      const width = host.offsetWidth
      const height = host.offsetHeight
      const dx = (light.x - 0.5) * light.proximity
      const dy = (light.y - 0.5) * light.proximity
      host.style.setProperty("--etch-x", `${-dx}px`)
      host.style.setProperty("--etch-y", `${0.8 - dy * 0.5}px`)
      host.style.setProperty("--reflection", `${36 + dx * 45}%`)
      draw?.({
        width,
        height,
        silver: variant === "primary" ? 1 : 0,
        lightX: light.x,
        lightY: light.y,
        proximity: light.proximity,
        press: light.press,
        pulse,
      })
    }

    const reset = () => {
      Object.assign(target, { x: 0.5, y: 0.5, proximity: 0, press: 0 })
      discharge = -Infinity
      invalidate()
    }

    // Let the neighboring key catch the same light before the pointer enters.
    const move = (event: PointerEvent) => {
      if (!visible || reduced.matches || event.pointerType === "touch") return
      const rect = host.getBoundingClientRect()
      const x = event.clientX - rect.left
      const y = event.clientY - rect.top
      const distance = Math.hypot(Math.max(0, -x, x - rect.width), Math.max(0, -y, y - rect.height))
      if (distance >= 96) {
        if (target.proximity) reset()
        return
      }
      target.x = Math.min(1, Math.max(0, x / rect.width))
      target.y = Math.min(1, Math.max(0, y / rect.height))
      target.proximity = (1 - distance / 96) ** 2
      invalidate()
    }

    const spark = () => {
      if (reduced.matches) return
      discharge = performance.now()
      invalidate()
    }
    const focus = () => {
      if (host.matches(":focus-visible")) spark()
    }
    const down = () => {
      target.press = 1
      invalidate()
    }
    const up = () => {
      target.press = 0
      invalidate()
    }

    const unregister = registerMetalSurface(canvas, (paint) => {
      draw = paint
      invalidate()
    })
    const resize = new ResizeObserver(invalidate)
    resize.observe(host)
    const observer = new IntersectionObserver(([entry]) => {
      visible = Boolean(entry?.isIntersecting)
      reset()
    })
    observer.observe(host)
    const controller = new AbortController()
    const opts = { signal: controller.signal, passive: true }
    reduced.addEventListener("change", reset, opts)
    window.addEventListener("pointermove", move, opts)
    window.addEventListener("blur", reset, opts)
    document.documentElement.addEventListener("pointerleave", reset, opts)
    host.addEventListener("pointerenter", spark, opts)
    host.addEventListener("focus", focus, opts)
    host.addEventListener("blur", reset, opts)
    host.addEventListener("pointerdown", down, opts)
    host.addEventListener("pointerup", up, opts)
    host.addEventListener("pointerleave", up, opts)
    host.addEventListener("pointercancel", reset, opts)
    return () => {
      controller.abort()
      resize.disconnect()
      observer.disconnect()
      cancelAnimationFrame(raf)
      unregister()
    }
  }, [variant])

  const external = href.startsWith("https:") || href.startsWith("http:")

  return (
    <Link
      href={href}
      target={external ? "_blank" : undefined}
      rel={external ? "noreferrer" : undefined}
      className={`metal-btn ${variant === "primary" ? "metal-btn-primary" : "metal-btn-dark"} ${className}`}
    >
      <canvas ref={canvasRef} aria-hidden="true" />
      <span className="metal-btn-label">{children}</span>
    </Link>
  )
}
