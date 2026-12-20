"use client"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization.ts"

import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import type { CodevalancheSessionRecoveryNotice } from "@/lib/codevalanche/recovery/sessionRecoveryViewModel.ts"

/**
 * The one-line notice for a run cut by a crash (ui-1141, 9 Nov 2026).
 *
 * 1.1.41 opened a large panel above the conversation on every start ("We could
 * not tell whether this run is still going", the raw task label, "No files
 * changed", Review changes and an orange End run) over runs that had long
 * finished. Recovery is now offered only on evidence that a run was cut, and
 * this is all of it: one line, Continue when it is safe, and Dismiss.
 *
 * What is shown, and when, comes from the notice built by the view model,
 * which is unit-tested; this file only renders it.
 */
export function CodevalancheSessionRecoveryPanel(props: {
  notice: CodevalancheSessionRecoveryNotice
  onContinue: () => void
  onDismiss: () => void
}) {
  const { notice } = props
  if (!notice.visible) return null
  return (
    <Banner
      tone={notice.tone}
      data-testid="codevalanche-session-recovery-notice"
      data-message={notice.messageKey}
      aria-live="polite"
      className="py-2"
      icon={notice.busy ? <Spinner className="size-[var(--cv-icon)]" /> : undefined}
      actionPlacement="end"
      action={notice.canContinue && !notice.busy ? (
        <Button
          size="sm"
          variant="outline"
          data-testid="codevalanche-session-recovery-continue"
          onClick={props.onContinue}
        >
          {studioT("studio.session.recovery.continue")}
        </Button>
      ) : undefined}
      onDismiss={notice.busy ? undefined : props.onDismiss}
      dismissLabel={studioT("studio.session.dismissRecovery")}
    >
      {studioT(notice.messageKey)}
    </Banner>
  )
}
