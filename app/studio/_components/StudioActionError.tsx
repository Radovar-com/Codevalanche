"use client"

import { Button } from "@/components/ui/button"
import { ErrorNotice, X } from "@/components/ui/icons"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { INLINE_PROSE_LINK_CLASS } from "@/lib/ui/inline-chip-styles"

export function StudioActionError({ message, onDismiss, onRetry, busy }: {
  message: string
  onDismiss: () => void
  onRetry?: () => void
  busy?: boolean
}) {
  return (
    <span role="alert" className="flex min-w-0 items-center gap-1.5 whitespace-normal text-start text-platform-caption text-[var(--cv-fg)]">
      <ErrorNotice aria-hidden="true" className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-danger)]" />
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 [overflow-wrap:anywhere]">
        <span dir="auto">{message}</span>
        {onRetry ? (
          <Button type="button" variant="unstyled" size="unstyled" disabled={busy} onClick={onRetry}
            className={INLINE_PROSE_LINK_CLASS + " underline"}>{studioT("studio.core.tryAgain")}</Button>
        ) : null}
      </span>
      <Button type="button" variant="unstyled" size="unstyled" aria-label={studioT("studio.core.dismiss")}
        className="inline-flex size-[var(--cv-control-sm)] shrink-0 items-center justify-center rounded-full text-[var(--cv-fg-muted)] ui-hover-surface"
        onClick={onDismiss}>
        <X aria-hidden="true" className="size-[var(--cv-icon)]" />
      </Button>
    </span>
  )
}
