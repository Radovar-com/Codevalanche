"use client"
import { useState } from "react"
import { AsciiCanvas, useAsciiReducedMotion } from "@/components/ui/ascii-canvas"
import { Button } from "@/components/ui/button"
import { Card, CardTitle, CardDescription } from "@/components/ui/card"
import { StatusPill } from "@/components/ui/status"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import type { AsciiCanvasVariant } from "@/components/ui/ascii-canvas-renderer.ts"

export function CodevalancheAsciiGallery({ reducedMotion, speed }: { reducedMotion: boolean; speed: number }) {
  const { t } = useCodevalancheStudioLocalization()
  const systemReduced = useAsciiReducedMotion()
  const staticMotion = reducedMotion || systemReduced
  const [active, setActive] = useState<AsciiCanvasVariant | null>("aurora")
  const variants = ["aurora", "knot", "tunnel", "terrain", "helix", "flux", "avalanche"] as const
  return <section id="ascii-surfaces" className="grid gap-4" data-testid="ascii-gallery" aria-labelledby="ascii-gallery-title">
    <div className="grid gap-1"><h2 id="ascii-gallery-title" className="text-platform-title-sm font-semibold">{t("studio.gallery.ascii.title")}</h2><p className="max-w-prose text-platform-caption text-[var(--cv-fg-muted)]">{t("studio.gallery.ascii.note")}</p></div>
    <div className="grid gap-6 [grid-template-columns:repeat(auto-fit,minmax(min(100%,28rem),1fr))]">
      {variants.map(variant => {
        const playing = active === variant && !staticMotion
        return <div key={variant} className="grid gap-3" data-testid={`ascii-study-${variant}`}>
          <div className="grid gap-1"><CardTitle>{t(`studio.gallery.ascii.${variant}Title`)}</CardTitle><CardDescription>{t(`studio.gallery.ascii.${variant}Body`)}</CardDescription></div>
          <Card padding="none" className="relative isolate min-h-96 overflow-hidden bg-[var(--cv-bg)]" data-testid={`ascii-demo-${variant}`}>
            <AsciiCanvas variant={variant} animated={active === variant} reducedMotion={staticMotion} speed={speed} />
            <div className="absolute end-4 top-4"><StatusPill tone={playing ? "accent" : "neutral"}>{t(playing ? "studio.gallery.ascii.playing" : "studio.gallery.ascii.still")}</StatusPill></div>
            <div className="relative flex min-h-96 flex-col items-start justify-end gap-2 p-6">
              <h3 className="text-platform-title-sm font-semibold text-[var(--cv-fg)]">{t("studio.gallery.ascii.previewTitle")}</h3>
              <p className="max-w-48 text-platform-caption text-[var(--cv-fg-secondary)]">{t("studio.gallery.ascii.previewBody")}</p>
              <Button variant={playing ? "secondary" : "outline"} size="sm" className="mt-2" aria-pressed={active === variant} aria-label={`${t(active === variant ? "studio.gallery.ascii.pause" : "studio.gallery.ascii.play")}: ${t(`studio.gallery.ascii.${variant}Title`)}`} onClick={() => setActive(active === variant ? null : variant)}>{t(active === variant ? "studio.gallery.ascii.pause" : "studio.gallery.ascii.play")}</Button>
            </div>
          </Card>
        </div>
      })}
    </div>
  </section>
}
