"use client"
import { useState, type ReactNode } from "react"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { Input } from "@/components/ui/input"

export function Color({ label, value, change, compact = false, ink = false }: {
  label: string; value: string; change: (value: string) => void; compact?: boolean; ink?: boolean
}) {
  const sample = <rect width="100%" height="100%" fill={/^#[0-9a-f]{6}$/iu.test(value) ? value : "none"} />
  return <label title={label} className="relative flex h-8 min-w-0 cursor-pointer items-center gap-2 rounded-[var(--ui-radius-md)] px-1.5 hover:bg-[var(--ui-bg-muted)] focus-within:ring-2 focus-within:ring-[var(--ui-brand-accent)]">
    {ink ? <span aria-hidden className="flex h-5 w-5 flex-col items-center justify-between font-serif cv-page-ink font-semibold leading-4">{t("studio.artifacts.colorSample")}
      <svg className="h-1 w-full overflow-hidden rounded-sm ring-1 ring-[var(--ui-border-subtle)]">{sample}</svg></span> :
      <svg aria-hidden className="cv-page-swatch shrink-0 overflow-hidden ring-1 ring-[var(--ui-border-strong)]">{sample}</svg>}
    {!compact && <span className="truncate">{label}</span>}
    <Input variant="bare" aria-label={label} type="color" value={value} onChange={event => change(event.target.value)}
      className="absolute inset-0 size-full cursor-pointer opacity-0" />
  </label>
}

type Numeric = { label: string; value: number; min: number; max: number; step: number; change: (value: string) => void }

/** Let people type intermediate numbers without replacing the preview with an invalid value. */
export function NumberField({ label, value, min, max, step, change, children }: Numeric & { children?: ReactNode }) {
  const [input, setInput] = useState<string | null>(null)
  function apply(n: number) {
    if (!Number.isFinite(n)) return
    const position = Math.round((n - min) / step)
    const snapped = Math.min(max, Math.max(min, min + position * step))
    const result = Number(snapped.toPrecision(12))
    if (result !== value) change(String(result))
  }
  return <label title={label} className="flex h-8 min-w-0 items-center gap-1 rounded-[var(--ui-radius-md)] bg-[var(--ui-bg-muted)] px-1.5 text-[var(--ui-text-muted)] focus-within:ring-1 focus-within:ring-[var(--ui-brand-accent)]">
    {children}
    <Input variant="bare" aria-label={label} type="number" step={step} min={min} max={max} value={input ?? value}
      onFocus={event => event.target.select()} onChange={event => setInput(event.target.value)}
      onBlur={() => { if (input) apply(Number(input)); setInput(null) }}
      onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); setInput(null) }
        if (event.key === "Enter") { event.preventDefault(); event.currentTarget.blur() }
        if (["ArrowDown", "ArrowUp"].includes(event.key)) {
          event.preventDefault()
          apply((input ? Number(input) : value) + step * (event.key === "ArrowUp" ? 1 : -1))
          setInput(null)
        }
      }}
      className="cv-page-number appearance-none text-center font-medium tabular-nums text-[var(--ui-text-primary)] outline-none [&::-webkit-inner-spin-button]:appearance-none" />
  </label>
}

export function Parameter({ label, value, min, max, step, change }: Numeric) {
  const ratio = Math.max(0, Math.min(1, (value-min)/(max-min)))
  return <label className="group flex min-w-0 flex-col gap-1 text-platform-caption">
    <span className="flex items-center justify-between gap-2">
      <span className="truncate text-[var(--ui-text-muted)]" title={label}>{label}</span>
      <output className="max-w-1/2 truncate font-medium tabular-nums">{value}</output>
    </span>
    <span className="relative flex h-5 items-center">
      <progress aria-hidden className="cv-page-slider w-full" value={ratio} max={1} />
      <Input variant="bare" type="range" min={min} max={max} step={step} value={value} aria-label={label}
        onChange={event => change(event.target.value)}
        className="absolute inset-0 h-full w-full cursor-pointer appearance-none rounded-md bg-transparent focus-visible:outline-2 focus-visible:outline-[var(--ui-brand-accent)] [&::-webkit-slider-thumb]:size-3.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-[var(--ui-bg-surface)] [&::-webkit-slider-thumb]:bg-[var(--ui-text-primary)] [&::-webkit-slider-thumb]:ring-1 [&::-webkit-slider-thumb]:ring-[var(--ui-border-subtle)]" />
    </span>
  </label>
}
