"use client"
import { CARD_SURFACE_CLASS } from "@/lib/ui/surface-styles"
import { EmptyState } from "@/components/ui/screen-states"

import type { ReactNode } from "react"

import { Button } from "@/components/ui/button"

import type { CodevalancheDesktopReleaseHistoryEntry } from "@/lib/desktop/updates/index.ts"
import { openCodevalancheReleaseHistory } from "@/app/studio/_components/codevalancheStudioExternalLinkOpen"
import { CodevalancheDesktopSafeResetSection } from "./CodevalancheDesktopSafeResetSection"
import {
  CodevalancheDesktopAboutLegalCard,
  CodevalancheDesktopAboutThirdPartyNotices,
} from "./CodevalancheDesktopAboutLegal"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import {
  SETTINGS_CARD_CLASS,
  SETTINGS_PAGE_CLASS,
  SETTINGS_PAGE_TITLE_CLASS,
  SETTINGS_ROW_DESCRIPTION_CLASS,
  SETTINGS_ROW_LABEL_CLASS,
} from "@/lib/ui/settings-layout-styles"

// "Release history" is the site's page now (owner, 30 Oct 2026), so About has no history view of its own.
export type CodevalancheDesktopReleaseHistoryView = "about" | "notices"

export function CodevalancheDesktopAboutReleaseHistory(input: {
  readonly updateControl?: ReactNode
  readonly automaticUpdatePreference?: ReactNode
  readonly currentVersion: string
  readonly view: CodevalancheDesktopReleaseHistoryView
  readonly onViewChange?: (view: CodevalancheDesktopReleaseHistoryView) => void
  readonly currentProjectName?: string | null
  readonly currentProjectPath?: string | null
}) {
  if (input.view === "notices") {
    return <CodevalancheDesktopAboutThirdPartyNotices onBack={() => input.onViewChange?.("about")} />
  }
  return (
    <section
      className={SETTINGS_PAGE_CLASS}
      aria-labelledby="codevalanche-about-title"
      data-testid="codevalanche-desktop-about-release-history"
    >
      <h2 id="codevalanche-about-title" className={SETTINGS_PAGE_TITLE_CLASS}>{settingsT("settings.about.title")}</h2>
      <div className={SETTINGS_CARD_CLASS}>
        <div className="flex items-center justify-between gap-4 border-b border-[var(--cv-border-subtle)] px-4 py-3">
          {/* The label alone (owner, 12 Oct 2026): a line under it only repeated it. */}
          <div className="min-w-0"><div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.about.version")}</div></div>
          <div className="flex flex-wrap items-center gap-3" data-about-version-update>
            <code className="shrink-0 text-platform-caption font-medium text-[var(--cv-fg-secondary)]">v{input.currentVersion}</code>
            {input.updateControl}
          </div>
        </div>
        {input.automaticUpdatePreference}
        <div className="flex items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0">
            <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.common.releaseHistory")}</div>
            <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("settings.about.revisitTheSameNotesCodevalancheShowsAfterAn")}</div>
          </div>
          <Button variant="native" size="unstyled"
            type="button"
            data-action="show-release-history"
            onClick={openCodevalancheReleaseHistory}
            className="shrink-0 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-strong)] bg-[var(--cv-surface-raised)] px-3 py-2 text-platform-caption font-semibold text-[var(--cv-fg-secondary)] ui-hover-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cv-border-strong)]"
          >
            {settingsT("settings.common.viewReleaseHistory")}</Button>
        </div>
      </div>
      <CodevalancheDesktopAboutLegalCard onShowThirdPartyNotices={() => input.onViewChange?.("notices")} />
      <CodevalancheDesktopSafeResetSection
        currentProjectName={input.currentProjectName}
        currentProjectPath={input.currentProjectPath}
      />
    </section>
  )
}

export function CodevalancheDesktopWhatsNewSummary(input: {
  readonly currentVersion: string
  readonly entry: CodevalancheDesktopReleaseHistoryEntry | null
  readonly onAcknowledge?: () => void
  readonly onViewHistory?: () => void
}) {
  if (!input.entry) return null
  return (
    <section
      aria-labelledby="codevalanche-whats-new-title"
      className={`cv-card overflow-hidden shadow-lg ${CARD_SURFACE_CLASS}`}
      data-testid="codevalanche-desktop-whats-new"
    >
      <header className="border-b border-[var(--cv-border-subtle)] px-4 py-4">
        <h2 id="codevalanche-whats-new-title" className="text-platform-h3 font-semibold text-[var(--cv-fg)]">
          {settingsT("settings.common.whatSNewInCodevalanche")}</h2>
        <p className="mt-1 text-platform-caption text-[var(--cv-fg-muted)]">
          v{input.currentVersion}{input.entry.dateLabel ? ` · ${input.entry.dateLabel}` : ""}
        </p>
      </header>
      <div className="max-h-[var(--cv-size-about-release-history-max-h)] space-y-6 overflow-y-auto px-4 py-4">
        <CodevalancheDesktopReleaseNoteSections entry={input.entry} onRetry={() => input.onViewHistory?.()} />
      </div>
      <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--cv-border-subtle)] px-4 py-3">
        {input.onViewHistory ? <Button variant="native" size="unstyled"
          type="button"
          data-action="show-complete-history"
          onClick={input.onViewHistory}
          className="rounded-[var(--cv-radius-control)] px-3 py-2 text-platform-caption font-semibold text-[var(--cv-fg-muted)] ui-hover-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cv-border-strong)]"
        >
          {settingsT("settings.common.viewReleaseHistory")}</Button> : null}
        <Button variant="native" size="unstyled"
          type="button"
          data-action="acknowledge-whats-new"
          onClick={input.onAcknowledge}
          className="rounded-[var(--cv-radius-control)] bg-[var(--cv-accent)] px-4 py-2 text-platform-caption font-semibold text-[var(--cv-accent-contrast)] ui-hover-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--cv-border-strong)]"
        >
          {settingsT("settings.about.gotIt")}</Button>
      </footer>
    </section>
  )
}

function CodevalancheDesktopReleaseNoteSections(input: {
  readonly onRetry: () => void
  readonly entry: CodevalancheDesktopReleaseHistoryEntry
}) {
  if (input.entry.isEmpty) {
    return (
      <EmptyState message={settingsT("settings.about.noDetailedNotesWereAuthoredForThisRelease")} actionLabel={settingsT("common.refresh")} onAction={input.onRetry} />
    )
  }
  return input.entry.sections.map((section) => (
    <section key={section.title} className="space-y-2">
      <h3 className="text-platform-caption font-semibold text-[var(--cv-fg)]">
        {section.title}
      </h3>
      <ul className="space-y-2">
        {section.items.map((item, index) => (
          <li
            key={`${section.title}-${index}`}
            // An ARIA role is a fixed token: the translated word ("notă",
            // "заметка") was no role at all outside English.
            role={item.tone === "warning" ? "note" : undefined}
            aria-label={item.tone === "warning"
              ? settingsT("settings.about.importantReleaseNote", { note: item.text })
              : undefined}
            className={item.tone === "warning"
              ? "rounded-[var(--cv-radius-panel)] border border-[color-mix(in_srgb,var(--cv-warning)_35%,var(--cv-border-subtle))] bg-[color-mix(in_srgb,var(--cv-warning)_9%,var(--cv-surface))] px-3 py-2 text-platform-caption text-[var(--cv-fg-secondary)]"
              : "pl-4 text-platform-caption text-[var(--cv-fg-muted)] before:-ml-4 before:mr-2 before:content-['•']"}
          >
            {item.text}
          </li>
        ))}
      </ul>
    </section>
  ))
}
