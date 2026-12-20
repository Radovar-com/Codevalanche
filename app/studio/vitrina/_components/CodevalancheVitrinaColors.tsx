"use client"

import { useEffect, useRef, useState } from "react"
import { Card } from "@/components/ui/card"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { vitrinaColorsCopy } from "@/lib/localization/codevalancheVitrinaColorsCopy"
import { CodevalancheVitrinaColorSources } from "./CodevalancheVitrinaColorSources"

const groups = [
  ["--cv-danger", "--cv-danger-subtle", "--cv-danger-contrast",
    "--cv-warning", "--cv-warning-subtle",
    "--cv-success", "--cv-success-subtle",
    "--cv-info", "--cv-info-subtle"],
  ["--cv-bg", "--cv-surface", "--cv-surface-raised", "--cv-surface-hover", "--cv-surface-selected", "--cv-chat-surface"],
  ["--cv-fg", "--cv-fg-secondary", "--cv-fg-muted", "--cv-border-subtle", "--cv-border", "--cv-border-strong"],
  ["--cv-accent", "--cv-accent-hover", "--cv-accent-contrast", "--cv-accent-subtle", "--cv-focus-ring"],
] as const

function colorHex(context: CanvasRenderingContext2D, color: string) {
  context.clearRect(0, 0, 1, 1)
  context.fillStyle = color
  context.fillRect(0, 0, 1, 1)
  const channels = Array.from(context.getImageData(0, 0, 1, 1).data)
  if (channels[3] === 255) channels.pop()
  return "#" + channels.map(channel => channel.toString(16).padStart(2, "0")).join("").toUpperCase()
}

export function CodevalancheVitrinaColors() {
  const { translator } = useCodevalancheStudioLocalization()
  const [title, description, statesHeading, , surfacesHeading, foregroundHeading, accentHeading] = vitrinaColorsCopy(translator.locale)
  const headings = [statesHeading, surfacesHeading, foregroundHeading, accentHeading] as const
  const section = useRef<HTMLElement>(null)
  const [values, setValues] = useState<Record<string, string>>({})

  useEffect(() => {
    const gallery = section.current
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 1
    const context = canvas.getContext("2d", { willReadFrequently: true })
    if (!gallery) return
    let frame = 0
    const read = () => {
      const swatches = gallery.querySelectorAll<HTMLElement>("[data-color-swatch]")
      setValues(Object.fromEntries([...swatches].map(swatch => {
        const color = getComputedStyle(swatch).backgroundColor
        return [swatch.dataset.colorSwatch!, context ? colorHex(context, color) : color]
      })))
    }
    const observer = new MutationObserver(() => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(read)
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "style", "data-theme-variant", "data-codevalanche-code-theme"],
    })
    read()
    return () => {
      observer.disconnect()
      cancelAnimationFrame(frame)
    }
  }, [])

  return <section ref={section} id="colors" aria-labelledby="vitrina-colors-title" className="grid min-w-0 gap-4">
    <header className="grid gap-1">
      <h2 id="vitrina-colors-title" className="text-platform-title font-semibold">{title}</h2>
      <p className="text-platform-caption text-[var(--cv-fg-muted)]">{description}</p>
    </header>
    {groups.map((tokens, index) => <div key={tokens[0]} className="grid min-w-0 gap-2">
      <h3 className="text-platform-label font-semibold">{headings[index]}</h3>
      <div className="grid min-w-0 gap-2 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
        {tokens.map(token => <Card padding="sm" key={token} id={"color-" + token.slice(2)} data-vitrina-example={headings[index]}
          className="grid min-w-0 gap-2 scroll-mt-[var(--vitrina-anchor-inset,var(--cv-control-lg))] p-3">
          <div aria-hidden data-color-swatch={token}
            className="h-[var(--cv-control-sm)] rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)]"
            style={{ backgroundColor: "var(" + token + ")" }} />
          <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2">
            <code data-vitrina-example-title dir="ltr" className="break-all text-platform-caption text-[var(--cv-fg-secondary)]">{token}</code>
            <code data-color-value dir="ltr" className="text-platform-caption font-medium tabular-nums">{values[token]}</code>
          </div>
        </Card>)}
      </div>
    </div>)}
    <CodevalancheVitrinaColorSources />
  </section>
}
