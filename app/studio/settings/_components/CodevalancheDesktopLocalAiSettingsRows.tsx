"use client"

import type { ReactNode } from "react"

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_GROUP_CLASS,
  SETTINGS_GROUP_TITLE_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from "@/lib/ui/settings-layout-styles"

/**
 * The Runtime pane's building blocks, in the layout every Settings page uses
 * (`settings-layout-styles.ts`): a titled group over one card of rows, each row
 * a label with at most one short line on the left and its control on the
 * right (owner, 20 Oct 2026: "one row per setting, like Gmail or Apple Mail").
 */
export function CodevalancheLocalAiSettingsGroup(input: {
  /** Left out when the page heading already names the group (Advanced's first card). */
  readonly title?: string
  readonly trailing?: ReactNode
  readonly testId?: string
  readonly children: ReactNode
}) {
  return (
    <section className={SETTINGS_GROUP_CLASS} data-testid={input.testId}>
      {input.title || input.trailing ? (
        <div className="flex min-w-0 items-center justify-between gap-3">
          {input.title ? <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{input.title}</h3> : null}
          {input.trailing}
        </div>
      ) : null}
      <div className={SETTINGS_CARD_CLASS}>{input.children}</div>
    </section>
  )
}

export function CodevalancheLocalAiSettingsRow(input: {
  readonly label: ReactNode
  readonly hint?: ReactNode
  readonly children?: ReactNode
  readonly testId?: string
}) {
  return (
    <div className="min-w-0 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0" data-testid={input.testId}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <div className={SETTINGS_ROW_LABEL_CLASS}>{input.label}</div>
          {input.hint ? <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{input.hint}</p> : null}
        </div>
        {input.children ? <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-end gap-2">{input.children}</div> : null}
      </div>
    </div>
  )
}

export type CodevalancheLocalAiChoice = { readonly value: string; readonly label: string }

/**
 * A value from a short list, through the app's shared Select. It keeps the
 * strong rest border editable Settings fields use (`Input variant="strong"`),
 * so the control still reads as a control at 3:1 against the card.
 */
export function CodevalancheLocalAiChoiceSelect(input: {
  readonly value: string
  readonly options: readonly CodevalancheLocalAiChoice[]
  readonly ariaLabel: string
  readonly onValueChange: (value: string) => void
  readonly testId?: string
  readonly widthClassName?: string
  readonly disabled?: boolean
  readonly placeholder?: string
}) {
  return (
    <Select value={input.value} onValueChange={input.onValueChange} disabled={input.disabled}>
      <SelectTrigger presentation="caption" size="sm" aria-label={input.ariaLabel} data-testid={input.testId}
        className={`border-[var(--cv-border-strong)] bg-[var(--cv-bg)] ${input.widthClassName ?? "w-[calc(var(--cv-u)*176)]"}`}>
        <SelectValue placeholder={input.placeholder} />
      </SelectTrigger>
      <SelectContent>
        {input.options.map((option) => (
          <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
