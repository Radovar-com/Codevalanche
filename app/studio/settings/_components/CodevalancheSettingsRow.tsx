"use client"

import type { ReactNode } from "react"
import { SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"

/** Layout variants retain the shipped DOM and spacing while sharing one row. */
export function CodevalancheSettingsRow(input: {
  title: ReactNode
  description?: ReactNode
  note?: ReactNode
  icon?: ReactNode
  layout?: "compact" | "grid" | "icon" | "stacked"
  /** "stacked" only: the row's vertical padding and how its control aligns. */
  spacing?: "py-2" | "py-3"
  align?: "center" | "start"
  /** "stacked" only: content under the label and control, inside the row. */
  after?: ReactNode
  /** Data attributes for the description paragraph. */
  descriptionData?: Readonly<Record<`data-${string}`, string>>
  children: ReactNode
}) {
  const layout = input.layout ?? "compact"
  if (layout === "stacked") {
    // A title alone is the label itself, without a text column around it.
    const label = input.description || input.note ? (
      <div className="min-w-0">
        <div className={SETTINGS_ROW_LABEL_CLASS}>{input.title}</div>
        {input.description ? <p className={SETTINGS_ROW_DESCRIPTION_CLASS} {...input.descriptionData}>{input.description}</p> : null}
        {input.note ? (
          <p className="mt-1 max-w-[calc(var(--cv-u)*448)] text-platform-caption text-[var(--cv-fg-muted)]">
            {input.note}
          </p>
        ) : null}
      </div>
    ) : <div className={SETTINGS_ROW_LABEL_CLASS}>{input.title}</div>
    return (
      <div className={input.spacing === "py-3"
        ? "min-w-0 border-b border-[var(--cv-border-subtle)] px-4 py-3 last:border-b-0"
        : "min-w-0 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0"}>
        <div className={input.align === "start"
          ? "flex min-w-0 items-start justify-between gap-4"
          : "flex min-w-0 items-center justify-between gap-4"}>
          {label}
          {input.children}
        </div>
        {input.after}
      </div>
    )
  }
  const text = (
    <div className="min-w-0">
      <div className={SETTINGS_ROW_LABEL_CLASS}>{input.title}</div>
      {input.description ? <p className={SETTINGS_ROW_DESCRIPTION_CLASS} {...input.descriptionData}>{input.description}</p> : null}
      {input.note ? (
        <p className="mt-1 max-w-[calc(var(--cv-u)*448)] text-platform-caption text-[var(--cv-fg-muted)]">
          {input.note}
        </p>
      ) : null}
    </div>
  )
  return (
    <div className={layout === "grid"
      ? "grid min-w-0 gap-3 border-b border-[var(--cv-border-subtle)] px-4 py-3 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center"
      : layout === "icon"
        ? "flex items-center justify-between gap-4 border-b border-[var(--cv-border-subtle)] px-4 py-4 last:border-b-0"
        : "flex min-w-0 items-center justify-between gap-4 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0"}>
      {layout === "icon" ? (
        <div className="flex min-w-0 items-start gap-3 text-[var(--cv-fg-muted)]">
          <span className="mt-1">{input.icon}</span>
          {text}
        </div>
      ) : text}
      {layout === "grid" ? <div className="flex flex-wrap items-center justify-end gap-2">{input.children}</div> : input.children}
    </div>
  )
}
