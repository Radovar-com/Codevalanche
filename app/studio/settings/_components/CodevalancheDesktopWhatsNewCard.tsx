"use client"

import { ArrowRight, X as XIcon } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog"
import type { CodevalancheDesktopWhatsNewCopy } from "@/lib/desktop/codevalancheDesktopWhatsNew.ts"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization";
import { cn } from "@/lib/utils"

// The shipped app tile: it brings its own dark ground, so it reads in both themes.
const APP_TILE_SRC = "/app-icons/codevalanche-app-icon-default.svg"

/** The arrow after a link, mirrored in right-to-left languages. */
function LinkArrow() {
  return <ArrowRight size="sm" className="inline-block rtl:-scale-x-100" />
}

/**
 * The small card in the bottom-left corner after an update: what the version
 * is about in one line, and a way into the full notes. Dismissed, it stays
 * dismissed for that version.
 */
export function CodevalancheDesktopWhatsNewCard(input: {
  readonly version: string
  /** A version without notes of its own has only the headline. */
  readonly copy: Pick<CodevalancheDesktopWhatsNewCopy, "headline"> & { readonly summary?: string }
  readonly placement?: "floating" | "inline"
  readonly onOpen: () => void
  readonly onDismiss: () => void
}) {
  return (
    <aside
      aria-labelledby="codevalanche-whats-new-card-title"
      data-testid="codevalanche-desktop-whats-new-card"
      className={cn(
        "w-[var(--cv-size-whats-new-card-w)] overflow-hidden rounded-[var(--cv-radius-surface)] border border-[var(--cv-border-subtle)] bg-[color-mix(in_srgb,var(--cv-surface)_88%,transparent)] shadow-[0_2px_4px_var(--shadow-color),0_20px_48px_var(--shadow-color)] backdrop-blur-xl",
        input.placement === "inline" ? "max-w-full" : "fixed bottom-4 start-4 z-40",
      )}
    >
      {/* The header band: the app tile on a soft glow, like a small cover. */}
      <div className="relative flex h-28 items-center justify-center overflow-hidden bg-[linear-gradient(135deg,color-mix(in_srgb,var(--cv-accent)_26%,var(--cv-surface-raised)),var(--cv-surface-raised)_70%)]">
        <div
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 bg-[radial-gradient(90%_120%_at_20%_0%,color-mix(in_srgb,var(--cv-fg)_14%,transparent),transparent_60%)]"
        />
        <img src={APP_TILE_SRC} alt="" width={52} height={52} className="relative h-13 w-13 rounded-[var(--cv-radius-panel)] shadow-[0_8px_20px_var(--shadow-color)]" />
        <Button
          variant="ghost"
          size="icon-sm"
          type="button"
          data-action="dismiss-whats-new"
          aria-label={settingsT("common.close")}
          onClick={input.onDismiss}
          className="absolute top-2 end-2"
        >
          <XIcon />
        </Button>
      </div>
      <div className="px-4 pt-4 pb-4">
        <p className="text-platform-caption font-semibold text-[var(--cv-accent)]">
          {settingsT("settings.whatsNew.newVersion", { version: input.version })}
        </p>
        <h2
          id="codevalanche-whats-new-card-title"
          className="mt-1 truncate text-platform-body-lg font-semibold text-[var(--cv-fg)]"
        >
          {input.copy.headline}
        </h2>
        {input.copy.summary ? <p className="mt-1 line-clamp-2 text-platform-body text-[var(--cv-fg-muted)]">{input.copy.summary}</p> : null}
        <Button
          variant="link"
          size="unstyled"
          type="button"
          data-action="open-whats-new"
          onClick={input.onOpen}
          className="cv-text-target mt-3 px-0 text-platform-body font-semibold"
        >
          {settingsT("settings.whatsNew.findOut")} <LinkArrow />
        </Button>
      </div>
    </aside>
  )
}

/**
 * The full notes, centered: a few sections, each a bold title, one plain
 * sentence and an optional muted detail. Any way out of it acknowledges it.
 */
export function CodevalancheDesktopWhatsNewDialog(input: {
  readonly open: boolean
  readonly version: string
  readonly dateLabel: string
  readonly copy: CodevalancheDesktopWhatsNewCopy
  readonly onAcknowledge: () => void
  readonly onViewHistory: () => void
}) {
  return (
    <Dialog open={input.open} onOpenChange={(open) => { if (!open) input.onAcknowledge() }}>
      <DialogContent
        closeLabel={settingsT("common.close")}
        data-testid="codevalanche-desktop-whats-new-dialog"
        // Focus lands on "Got it", the one answer most people give, not on
        // the history link that happens to come first.
        onOpenAutoFocus={(event) => {
          const acknowledge = (event.currentTarget as HTMLElement | null)
            ?.querySelector<HTMLElement>('[data-action="acknowledge-whats-new"]')
          if (!acknowledge) return
          event.preventDefault()
          acknowledge.focus()
        }}
        className="flex max-h-[var(--cv-size-whats-new-card-max-h)] flex-col gap-0 overflow-hidden rounded-[var(--cv-radius-surface)] p-0 sm:max-w-[var(--cv-size-dialog-standard)]"
      >
        <header className="flex items-center gap-4 px-6 pt-6 pb-4">
          <img src={APP_TILE_SRC} alt="" width={44} height={44} className="size-[var(--cv-control-lg)] shrink-0 rounded-[var(--cv-radius-panel)]" />
          <div className="min-w-0">
            <DialogTitle className="text-platform-h3 font-semibold text-[var(--cv-fg)]">
              {settingsT("settings.whatsNew.title")}
            </DialogTitle>
            <DialogDescription className="mt-1 text-platform-body text-[var(--cv-fg-muted)]">
              v{input.version}{input.dateLabel ? ` · ${input.dateLabel}` : ""}
            </DialogDescription>
          </div>
        </header>
        <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-6 pb-6" data-whats-new-sections>
          {input.copy.sections.map((section) => (
            <section key={section.title} className="space-y-2">
              <h3 className="text-platform-body-lg font-semibold text-[var(--cv-fg)]">{section.title}</h3>
              <p className="text-platform-body text-[var(--cv-fg-secondary)]">{section.body}</p>
              {section.detail ? (
                <p className="text-platform-body text-[var(--cv-fg-muted)]">{section.detail}</p>
              ) : null}
            </section>
          ))}
        </div>
        <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--cv-border-subtle)] px-6 py-4">
          <Button
            variant="ghost"
            size="sm"
            type="button"
            data-action="show-complete-history"
            onClick={input.onViewHistory}
          >
            {settingsT("settings.common.viewReleaseHistory")} <LinkArrow />
          </Button>
          <Button
            size="sm"
            type="button"
            data-action="acknowledge-whats-new"
            onClick={input.onAcknowledge}
            className="px-4"
          >
            {settingsT("settings.about.gotIt")}
          </Button>
        </footer>
      </DialogContent>
    </Dialog>
  )
}
