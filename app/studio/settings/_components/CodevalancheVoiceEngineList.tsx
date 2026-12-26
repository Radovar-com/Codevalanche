"use client"

import { Spinner } from "@/app/_components/Spinner"
import { Button } from "@/components/ui/button"
import { Download, Mic, Trash2 } from "@/components/ui/icons"
import type { ReactNode } from "react"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { cn } from "@/lib/utils"
import type {
  CodevalancheVoiceInstalledEngineRow,
  CodevalancheVoiceStatusLine,
  CodevalancheVoiceInstalledSummary,
  CodevalancheVoiceProviderSupportRow,
  CodevalancheVoiceVariantOfferKind,
  CodevalancheVoiceVariantRow,
  CodevalancheVoiceVariantStatusTone,
} from "./codevalancheDesktopSettingsVoiceSectionModel"

function toneClass(tone: CodevalancheVoiceVariantStatusTone): string {
  if (tone === "success") return "text-[var(--cv-success)]"
  if (tone === "warning") return "text-[var(--cv-warning)]"
  if (tone === "danger") return "text-[var(--cv-danger)]"
  return "text-[var(--cv-fg-muted)]"
}

function toneDotClass(tone: CodevalancheVoiceVariantStatusTone): string {
  if (tone === "success") return "bg-[var(--cv-success)]"
  if (tone === "warning") return "bg-[var(--cv-warning)]"
  if (tone === "danger") return "bg-[var(--cv-danger)]"
  return "bg-[var(--cv-fg-muted)]"
}

export function CodevalancheVoiceEngineStatusLine({ statusLine, children }: {
  readonly statusLine: CodevalancheVoiceStatusLine
  readonly children?: ReactNode
}) {
  return (
    <div
      data-testid="codevalanche-voice-status-line"
      role="status"
      className="flex min-w-0 flex-wrap items-center gap-2 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-4 py-3"
    >
      <span aria-hidden="true" className={cn("h-2 w-2 shrink-0 rounded-[var(--cv-radius-pill)]", toneDotClass(statusLine.tone))} />
      <Mic className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" aria-hidden="true" />
      <span className="min-w-0 flex-1 text-platform-caption font-semibold text-[var(--cv-fg)]">
        {statusLine.text}
        {statusLine.detail ? (
          <span className="ml-1 font-normal text-[var(--cv-fg-muted)]">{statusLine.detail}</span>
        ) : null}
      </span>
      {children}
    </div>
  )
}

export function CodevalancheVoiceEngineList({
  rows, installedSummary, pendingModelIds, renderOffers, renderWithdrawnRemove,
}: {
  readonly rows: readonly CodevalancheVoiceVariantRow[]
  readonly installedSummary: CodevalancheVoiceInstalledSummary
  readonly pendingModelIds: readonly string[]
  readonly renderOffers: (row: CodevalancheVoiceVariantRow, isPending: boolean) => ReactNode
  readonly renderWithdrawnRemove: (row: CodevalancheVoiceInstalledEngineRow, isPending: boolean) => ReactNode
}) {
  const installedAtById = new Map(installedSummary.rows.map((row) => [row.modelId, row.installedAtLabel]))
  // Bytes on disk whose catalog entry was withdrawn still get a row, so they
  // can be reclaimed: the one list covers everything the old two did (V-8).
  const withdrawnRows = installedSummary.rows.filter(
    (row) => !rows.some((catalogRow) => catalogRow.variant.id === row.modelId),
  )
  const { totalLabel } = installedSummary
  return (
    <div className="space-y-2">
      <h4 className="text-platform-caption font-semibold text-[var(--cv-fg)]">
        {settingsT("settings.voice.speechEngineOnThisComputer")}</h4>
      {rows.map((row) => {
        const isPending = pendingModelIds.includes(row.variant.id)
        const installedAt = installedAtById.get(row.variant.id) ?? null
        return (
          <div
            key={row.variant.id}
            data-voice-variant={row.variant.id}
            className="rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] p-3"
          >
            <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2">
                  <span
                    aria-hidden="true"
                    className={cn("h-2 w-2 shrink-0 rounded-[var(--cv-radius-pill)]", toneDotClass(row.statusTone))}
                  />
                  <span className="truncate text-platform-caption font-semibold text-[var(--cv-fg)]">
                    {row.variant.label}
                  </span>
                  {row.variant.recommended ? (
                    <span className="shrink-0 rounded-[var(--cv-radius-pill)] border border-[color-mix(in_srgb,var(--cv-accent)_35%,transparent)] px-2 py-0 text-platform-caption font-medium text-[var(--cv-accent)]">
                      {settingsT("common.recommended")}</span>
                  ) : null}
                  <span className={cn("shrink-0 text-platform-caption font-medium", toneClass(row.statusTone))}>
                    {row.statusLabel}
                  </span>
                </div>
                <p className="mt-1 text-platform-caption text-[var(--cv-fg-secondary)]">
                  {row.variant.summary}
                </p>
                <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
                  {row.sizeLabel} · {row.variant.speedNote}
                  {installedAt ? ` · ${settingsT("settings.voice.installedAt", { date: installedAt })}` : ""}
                </p>
                <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
                  {row.variant.languageNotes}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {isPending ? <Spinner className="size-[var(--cv-icon)]" /> : null}
                {renderOffers(row, isPending)}
              </div>
            </div>

            {row.unavailableReason ? (
              // Stated, never rendered as a control. A button that cannot
              // succeed teaches the user to keep clicking it.
              <p className="mt-2 rounded-[var(--cv-radius-panel)] border border-[color-mix(in_srgb,var(--cv-warning)_30%,var(--cv-border-subtle))] bg-[var(--cv-warning-subtle)] px-2 py-2 text-platform-caption text-[var(--cv-fg-secondary)]">
                {row.unavailableReason}
              </p>
            ) : null}

            {row.errorMessage ? (
              <p role="alert" className="mt-2 text-platform-caption font-medium text-[var(--cv-danger)]">
                {row.errorMessage}
              </p>
            ) : null}

            {row.progress ? (
              <div className="mt-2 space-y-2">
                <div
                  role="progressbar"
                  aria-label={`${row.progress.headline} ${row.variant.label}`}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={row.progress.determinate ? row.progress.percent : undefined}
                  aria-valuetext={row.progress.ariaValueText}
                  className="h-1.5 w-full overflow-hidden rounded-[var(--cv-radius-control)] bg-[var(--cv-surface-raised)]"
                >
                  <div
                    className={cn(
                      "h-full rounded-[var(--cv-radius-control)] bg-[var(--cv-accent)]",
                      row.progress.determinate ? "" : "opacity-50",
                    )}
                    style={{ width: `${row.progress.determinate ? row.progress.percent : 100}%` }}
                  />
                </div>
                <p className="text-platform-caption text-[var(--cv-fg-muted)]">
                  {row.progress.headline} · {row.progress.detail}
                </p>
              </div>
            ) : null}
          </div>
        )
      })}
      {withdrawnRows.map((row) => (
        <div
          key={row.modelId}
          data-voice-variant={row.modelId}
          className="flex min-w-0 items-center justify-between gap-3 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] p-3"
        >
          <div className="min-w-0">
            <div className="truncate text-platform-caption font-semibold text-[var(--cv-fg)]">
              {row.label}
            </div>
            <div className="mt-1 truncate text-platform-caption text-[var(--cv-fg-muted)]">
              {row.sizeLabel}
              {row.installedAtLabel
                ? ` · ${settingsT("settings.voice.installedAt", { date: row.installedAtLabel })}`
                : ""}
            </div>
          </div>
          {renderWithdrawnRemove(row, pendingModelIds.includes(row.modelId))}
        </div>
      ))}
      {totalLabel ? (
        <p className="text-platform-caption font-medium text-[var(--cv-fg-muted)]">
          {settingsT("settings.voice.speechEnginesDiskUse", { size: totalLabel })}
        </p>
      ) : null}
    </div>
  )
}

export function CodevalancheVoiceProviderSupport({ rows: providerRows }: {
  readonly rows: readonly CodevalancheVoiceProviderSupportRow[]
}) {
  return (
    <section className="space-y-2">
      <h4 className="text-platform-caption font-semibold text-[var(--cv-fg)]">
        {settingsT("settings.voice.providersThatTranscribe")}
      </h4>
      <div className="space-y-2">
        <p className="text-platform-caption text-[var(--cv-fg-muted)]">
          {settingsT("settings.voice.thisListIsBasedOnCodevalancheSVerified")}</p>
        {providerRows.map((row) => (
          <div
            key={row.providerId}
            data-voice-provider={row.providerId}
            className="flex min-w-0 flex-wrap items-baseline justify-between gap-2 rounded-[var(--cv-radius-panel)] border border-[var(--cv-border-subtle)] px-3 py-2"
          >
            <div className="min-w-0">
              <div className="truncate text-platform-caption font-semibold text-[var(--cv-fg)]">
                {row.label}
              </div>
              <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
                {row.detail}
              </p>
            </div>
            <span className={cn("shrink-0 text-platform-caption font-medium", toneClass(row.tone))}>
              {row.statusLabel}
            </span>
          </div>
        ))}
      </div>
    </section>
  )
}

export function renderEngineOffers(
  row: CodevalancheVoiceVariantRow, isPending: boolean,
  onOffer: (kind: CodevalancheVoiceVariantOfferKind, modelId: string) => void,
  onRemove: (model: { readonly modelId: string; readonly label: string }) => void,
) {
  return row.offers.map((offer) => {
    const removing = offer.kind === "remove"
    const installing = offer.kind === "install"
    const Icon = removing ? Trash2 : installing ? Download : null
    const label = removing
      ? settingsT("settings.voice.removeVariant", { variant: row.variant.label })
      : `${offer.label} — ${row.variant.label}`
    return (
      <Button
        key={offer.kind}
        type="button"
        variant={removing ? "outline" : installing ? "default" : "secondary"}
        size="sm"
        aria-label={label}
        disabled={isPending}
        onClick={removing
          ? () => onRemove({ modelId: row.variant.id, label: row.variant.label })
          : () => onOffer(offer.kind, row.variant.id)}
      >
        {Icon ? <Icon className="mr-2 size-[var(--cv-icon)]" /> : null}
        {offer.label}
      </Button>
    )
  })
}

export function renderWithdrawnEngineRemove(
  row: CodevalancheVoiceInstalledEngineRow, isPending: boolean,
  onRemove: (model: { readonly modelId: string; readonly label: string }) => void,
) {
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      aria-label={settingsT("settings.voice.removeRow", { row: row.label })}
      disabled={isPending}
      onClick={() => onRemove({ modelId: row.modelId, label: row.label })}
    >
      <Trash2 className="mr-2 size-[var(--cv-icon)]" />
      {settingsT("common.remove")}</Button>
  )
}
