"use client"

import { useEffect, useRef } from 'react'
import { useAsciiReducedMotion } from '@/components/ui/ascii-canvas'
import type { StudioProAsciiVariant } from './codevalancheStudioVisualAppearance.ts'

const GLYPHS = [' ', '·', '·', '∶', '⁖', '⁘', '░', '▒', '▓', '█'] as const

type Rgb = readonly [number, number, number]
type Palette = {
  bg0: string; bg1: string; bg2: string
  glow0: string; glow1: string; glow2: string
  low: Rgb; mid: Rgb; hi: Rgb
}

const PALETTES: Record<StudioProAsciiVariant, Palette> = {
  'amber-dune': {
    bg0: '#0f0b09', bg1: '#1a110c', bg2: '#2d180e',
    glow0: 'rgba(255, 198, 140, 0.30)', glow1: 'rgba(226, 114, 52, 0.12)', glow2: 'rgba(15, 11, 9, 0)',
    low: [118, 68, 46], mid: [236, 148, 84], hi: [255, 236, 210],
  },
  'orbital-flux': {
    bg0: '#070e12', bg1: '#0b1a23', bg2: '#0f2c38',
    glow0: 'rgba(94, 234, 212, 0.28)', glow1: 'rgba(56, 189, 248, 0.12)', glow2: 'rgba(7, 14, 18, 0)',
    low: [38, 108, 130], mid: [56, 189, 248], hi: [212, 252, 245],
  },
  'aurora-prism': {
    bg0: '#0c0916', bg1: '#18102b', bg2: '#2c1747',
    glow0: 'rgba(216, 180, 254, 0.30)', glow1: 'rgba(244, 114, 182, 0.12)', glow2: 'rgba(12, 9, 22, 0)',
    low: [96, 62, 148], mid: [192, 132, 252], hi: [252, 226, 255],
  },
}

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v)

function sampleField(variant: StudioProAsciiVariant, nx: number, ny: number, t: number): number {
  const dx = (nx - 0.72) * 2.05
  const dy = (ny - 0.48) * 1.4
  const r = Math.hypot(dx, dy)

  if (variant === 'amber-dune') {
    const fold1 = Math.sin((nx * 4.5 - ny * 2.7) * 1.65 - t * 0.95 + Math.sin(ny * 3.4 + t * 0.45) * 0.75)
    const fold2 = Math.cos((nx * 2.4 + ny * 4.0) * 1.25 + t * 0.55) * 0.42
    const peak = Math.exp(-r * r * 2.6) * 0.95
    return (fold1 * 0.5 + fold2 * 0.32) * (0.45 + peak * 0.85) + peak * 0.52
  }

  if (variant === 'orbital-flux') {
    const angle = Math.atan2(dy, dx)
    const ring1 = Math.sin(r * 13.0 - t * 2.1) * Math.exp(-r * 1.1)
    const ring2 = Math.cos(r * 7.0 + angle * 2.0 - t * 0.85) * 0.44 * Math.exp(-r * 0.82)
    const core = Math.exp(-r * r * 12.5) * (0.85 + 0.15 * Math.sin(t * 2.2))
    const wave = Math.sin(nx * 5.0 + ny * 3.0 + t * 0.6) * 0.12
    return ring1 * 0.56 + ring2 + core + wave
  }

  // aurora-prism: flowing vertical/diagonal northern-lights curtains
  const sway = Math.sin(ny * 3.2 - t * 0.7) * 0.35 + Math.cos(nx * 2.8 + t * 0.5) * 0.25
  const curtain1 = Math.sin((nx * 6.2 + sway * 2.1) - t * 0.85) * Math.exp(-Math.pow(ny - 0.46, 2) * 2.6)
  const curtain2 = Math.cos((nx * 4.1 - ny * 2.5) + t * 0.65) * 0.55
  const halo = Math.exp(-r * r * 2.4) * 0.85
  return curtain1 * 0.58 + curtain2 * 0.32 + halo * 0.55
}

/**
 * Living 3D-lit volumetric Pro ASCII shader canvas.
 * Runs at ≤30 fps, pauses automatically when offscreen or hidden, and respects prefers-reduced-motion.
 */
export function ProAsciiCanvas({ variant, animated = true }: { variant: StudioProAsciiVariant; animated?: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null)
  const reducedMotion = useAsciiReducedMotion()
  const shouldAnimate = animated && !reducedMotion

  useEffect(() => {
    const canvas = ref.current
    const host = canvas?.parentElement
    if (!canvas || !host) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return

    const palette = PALETTES[variant]
    let width = 0
    let height = 0
    let visible = true
    let rafId = 0
    let lastDraw = 0
    let pointerX = -1
    let pointerY = -1
    const startMs = performance.now()

    const draw = (nowMs: number) => {
      if (width < 4 || height < 4) return
      const t = shouldAnimate ? (nowMs - startMs) * 0.001 : 0.85

      // Deep velvety background
      const bg = ctx.createLinearGradient(0, 0, width, height)
      bg.addColorStop(0, palette.bg0)
      bg.addColorStop(0.55, palette.bg1)
      bg.addColorStop(1, palette.bg2)
      ctx.fillStyle = bg
      ctx.fillRect(0, 0, width, height)

      // Ambient volumetric focal glow (subtle breathing)
      const breath = shouldAnimate ? Math.sin(t * 0.9) * 0.04 : 0
      const fx = width * (0.72 + breath)
      const fy = height * (0.48 - breath * 0.5)
      const glow = ctx.createRadialGradient(fx, fy, 2, fx, fy, Math.max(width, height) * 0.65)
      glow.addColorStop(0, palette.glow0)
      glow.addColorStop(0.45, palette.glow1)
      glow.addColorStop(1, palette.glow2)
      ctx.fillStyle = glow
      ctx.fillRect(0, 0, width, height)

      const cellW = 7.0
      const cellH = 9.0
      const cols = Math.ceil(width / cellW)
      const rows = Math.ceil(height / cellH)

      ctx.font = '600 9.5px ui-monospace, "Cascadia Code", "JetBrains Mono", Consolas, monospace'
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'

      const eps = 0.014
      const lx = 0.54 + Math.sin(t * 0.45) * 0.14
      const ly = -0.44 + Math.cos(t * 0.35) * 0.1
      const lz = 0.72

      for (let row = 0; row < rows; row++) {
        const py = (row + 0.5) * cellH
        const ny = py / height
        for (let col = 0; col < cols; col++) {
          const px = (col + 0.5) * cellW
          const nx = px / width

          const z = sampleField(variant, nx, ny, t)
          const zx = (sampleField(variant, nx + eps, ny, t) - z) / eps
          const zy = (sampleField(variant, nx, ny + eps, t) - z) / eps

          const invLen = 1 / Math.hypot(-zx, -zy, 1)
          const diffuse = clamp((-zx * lx - zy * ly + lz) * invLen, 0, 1)
          const specular = Math.pow(diffuse, 5) * 0.68

          // Subtle pointer shimmer when hovering
          let boost = 0
          if (pointerX >= 0 && pointerY >= 0) {
            const pd = Math.hypot(px - pointerX, py - pointerY)
            if (pd < 68) boost = (1 - pd / 68) * 0.28
          }

          const leftCalm = clamp((nx - 0.02) / 0.52, 0.22, 1)
          const lum = clamp(((z + 0.55) * 0.5 + diffuse * 0.42 + specular + boost) * leftCalm, 0, 1)

          const glyphIdx = Math.min(GLYPHS.length - 1, Math.floor(lum * GLYPHS.length))
          const ch = GLYPHS[glyphIdx]
          if (ch === ' ') continue

          let r: number, g: number, b: number
          if (lum < 0.58) {
            const k = lum / 0.58
            r = Math.round(palette.low[0] + (palette.mid[0] - palette.low[0]) * k)
            g = Math.round(palette.low[1] + (palette.mid[1] - palette.low[1]) * k)
            b = Math.round(palette.low[2] + (palette.mid[2] - palette.low[2]) * k)
          } else {
            const k = (lum - 0.58) / 0.42
            r = Math.round(palette.mid[0] + (palette.hi[0] - palette.mid[0]) * k)
            g = Math.round(palette.mid[1] + (palette.hi[1] - palette.mid[1]) * k)
            b = Math.round(palette.mid[2] + (palette.hi[2] - palette.mid[2]) * k)
          }

          const alpha = clamp(0.18 + lum * 0.82, 0.14, 0.98)
          ctx.fillStyle = `rgba(${r},${g},${b},${alpha.toFixed(2)})`
          ctx.fillText(ch, px, py)
        }
      }
    }

    const tick = (now: number) => {
      rafId = 0
      if (!visible || document.hidden || !shouldAnimate) return
      if (now - lastDraw >= 33) {
        lastDraw = now
        draw(now)
      }
      rafId = window.requestAnimationFrame(tick)
    }

    const schedule = () => {
      if (shouldAnimate && visible && !document.hidden) {
        if (!rafId) rafId = window.requestAnimationFrame(tick)
      } else {
        if (rafId) { window.cancelAnimationFrame(rafId); rafId = 0 }
        draw(performance.now())
      }
    }

    const resize = () => {
      const bounds = host.getBoundingClientRect()
      width = Math.max(0, Math.round(bounds.width))
      height = Math.max(0, Math.round(bounds.height))
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      draw(performance.now())
      schedule()
    }

    const onMove = (event: PointerEvent) => {
      if (!shouldAnimate) return
      const b = host.getBoundingClientRect()
      const x = event.clientX - b.left
      const y = event.clientY - b.top
      if (x >= 0 && y >= 0 && x <= b.width && y <= b.height) {
        pointerX = x; pointerY = y
      } else {
        pointerX = -1; pointerY = -1
      }
    }

    const onVis = () => schedule()
    const io = new IntersectionObserver(entries => {
      visible = entries.some(e => e.isIntersecting)
      schedule()
    })
    const ro = new ResizeObserver(resize)

    io.observe(host)
    ro.observe(host)
    document.addEventListener('visibilitychange', onVis)
    window.addEventListener('pointermove', onMove, { passive: true })
    resize()

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId)
      io.disconnect()
      ro.disconnect()
      document.removeEventListener('visibilitychange', onVis)
      window.removeEventListener('pointermove', onMove)
      canvas.width = 0
      canvas.height = 0
    }
  }, [variant, shouldAnimate])

  return <canvas ref={ref} aria-hidden="true" data-slot="pro-ascii-canvas" data-variant={variant} data-animated={shouldAnimate ? 'true' : 'false'} className="pointer-events-none absolute inset-0 h-full w-full select-none" />
}
