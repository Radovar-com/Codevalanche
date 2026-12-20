"use client"

/**
 * The first thing a user with no speech engine sees when they press the mic.
 *
 * THE DEFECT THIS PREVENTS. Codevalanche's dictation is free, offline and private,
 * and until this dialog existed there was no way to find that out from the
 * composer. The microphone simply was not drawn, so the honest conclusion from
 * the screen was "this app cannot do that" — and a user who reaches that
 * conclusion never opens Settings to check.
 *
 * WHY A MODAL RATHER THAN AN INLINE STUB IN THE COMPOSER. The composer's bottom
 * row is roughly thirty pixels tall and already carries the model picker, the
 * attachments control and send. The four things worth saying here — free,
 * offline, one download, private — do not fit in a tooltip, and compressing
 * them into one produces the kind of line that gets read as marketing and
 * ignored. This is a once-per-machine question, so it is allowed to take the
 * screen once, and only in response to a press.
 *
 * THE SHELL AND THE BODY ARE SEPARATE EXPORTS ON PURPOSE. Radix's portal
 * renders nothing outside a browser, so a dialog whose content is only
 * reachable through the portal is content no server-side render — and no test
 * built on one — can ever see. The body is therefore renderable on its own, and
 * what a user reads is asserted directly rather than inferred from the props it
 * was handed.
 */

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { useMemo, useState } from "react"
import { Check, Download, Mic, Warning } from "@/components/ui/icons"

import { openCodevalancheVoiceSettings } from "@/lib/codevalanche/voice/codevalancheVoiceModelCatalog.ts"

import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  buildCodevalancheVoiceInstallDialogCopy,
  type CodevalancheVoiceInstallDialogCopy,
} from "./codevalancheComposerVoiceInstallDialogModel.ts"

export type CodevalancheComposerVoiceInstallDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  /**
   * The user chose "Not now". Distinct from `onOpenChange(false)`: pressing
   * Escape or clicking away is "I misclicked", while this is a decision worth
   * remembering, and conflating them silences the invitation for people who
   * never made one.
   */
  onDismiss: () => void
  /**
   * Lets a host that already owns an in-place Settings surface open it its own
   * way. When absent the dialog opens Codevalanche's Settings dialog itself, so the
   * primary action is never a no-op.
   */
  onOpenSettings?: (() => void) | null
  /** Injected in tests; production reads the catalog. */
  copy?: CodevalancheVoiceInstallDialogCopy
  /**
   * Maintainer, 24 Nov 2026: the warning with acceptance shown before the voice is
   * ever sent to a cloud provider. Present only while a saved key could take
   * the voice and the person has not said yes; `label` names that provider.
   */
  cloudOffer?: CodevalancheVoiceInstallDialogCloudOffer | null
}

export type CodevalancheVoiceInstallDialogCloudOffer = {
  readonly label: string
  accept(): Promise<boolean>
}

export function CodevalancheComposerVoiceInstallDialog(input: CodevalancheComposerVoiceInstallDialogProps) {
  return (
    <Dialog open={input.open} onOpenChange={input.onOpenChange}>
      <DialogContent
        closeLabel={studioT("studio.core.close")}
        className="max-w-md gap-3 p-4 sm:max-w-md"
        // The acceptance is the first button in the dialog. It must never be
        // the one Enter presses when the dialog opens: focus goes to the
        // dialog's own primary action instead.
        onOpenAutoFocus={input.cloudOffer ? (event) => {
          const primary = (event.currentTarget as HTMLElement | null)?.querySelector<HTMLElement>("[data-testid='voice-install-settings-link']")
          if (!primary) return
          event.preventDefault()
          primary.focus()
        } : undefined}
      >
        <CodevalancheComposerVoiceInstallDialogBody
          copy={input.copy}
          onOpenSettings={input.onOpenSettings}
          cloudOffer={input.cloudOffer ?? null}
          onNavigate={() => input.onOpenChange(false)}
          onDismiss={() => {
            input.onDismiss()
            input.onOpenChange(false)
          }}
        />
      </DialogContent>
    </Dialog>
  )
}

export function CodevalancheComposerVoiceInstallDialogBody(input: {
  copy?: CodevalancheVoiceInstallDialogCopy
  onDismiss: () => void
  /** Fired after the user takes the primary action, so the shell can close. */
  onNavigate?: () => void
  onOpenSettings?: (() => void) | null
  cloudOffer?: CodevalancheVoiceInstallDialogCloudOffer | null
}) {
  const copy = useMemo(() => input.copy ?? buildCodevalancheVoiceInstallDialogCopy(), [input.copy])
  const openSettings = input.onOpenSettings
  const cloudOffer = input.cloudOffer ?? null
  const [cloudOfferState, setCloudOfferState] = useState<"idle" | "saving" | "failed">("idle")
  const acceptCloudOffer = () => {
    if (!cloudOffer || cloudOfferState === "saving") return
    setCloudOfferState("saving")
    void cloudOffer.accept().catch(() => false).then((saved) => {
      if (!saved) {
        setCloudOfferState("failed")
        return
      }
      setCloudOfferState("idle")
      input.onNavigate?.()
    })
  }

  return (
    <div data-testid="voice-install-dialog" className="space-y-3">
      <DialogHeader className="gap-1">
        <div className="mb-1 flex h-8 w-8 items-center justify-center rounded-md bg-[var(--cv-surface-raised)] text-[var(--codevalanche-teal)]">
          <Mic className="size-[var(--cv-icon)]" />
        </div>
        <DialogTitle className="text-base">{copy.title}</DialogTitle>
        <DialogDescription className="text-xs">{copy.lead}</DialogDescription>
      </DialogHeader>

      <ul className="space-y-2">
        {copy.points.map((point) => (
          <li
            key={point.id}
            data-testid={`voice-install-point-${point.id}`}
            className="flex gap-2 text-xs text-[var(--codevalanche-neutral-700)]"
          >
            <Check className="mt-1 size-[var(--cv-icon)] shrink-0 text-[var(--codevalanche-teal)]" />
            <span>{point.text}</span>
          </li>
        ))}
      </ul>

      {copy.downloadSizeLine ? (
        <div className="rounded-md border border-[var(--cv-border-subtle)] bg-[var(--cv-surface-raised)] px-3 py-2">
          <div className="flex items-center gap-2 text-sm font-semibold text-[var(--codevalanche-neutral-900)]">
            <Download className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
            <span data-testid="voice-install-size">
              {copy.variantLabel ? `${copy.variantLabel} · ` : ""}
              {copy.downloadSizeLine}
            </span>
          </div>
          {copy.languageNote ? (
            <p
              data-testid="voice-install-language-note"
              className="mt-1 text-xs text-[var(--cv-fg-muted)]"
            >
              {copy.languageNote}
            </p>
          ) : null}
        </div>
      ) : null}

      {/*
        The fail-closed half of the catalog, said out loud. An engine whose
        checksum has not been captured will refuse to download, and a user sent
        to Settings without being told that arrives at a wall with no
        explanation of who put it there.
      */}
      {copy.blockedReason ? (
        <div
          data-testid="voice-install-blocked"
          role="status"
          className="flex gap-2 rounded-md border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] px-3 py-2 text-xs text-[var(--codevalanche-neutral-600)]"
        >
          <Warning className="mt-1 size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
          <span>{copy.blockedReason}</span>
        </div>
      ) : null}

      {/*
        24 Nov 2026: the voice goes to a cloud provider only after this. The
        block names who would receive the audio and under whose terms, and the
        acceptance is its own button, apart from the dialog's two actions, so
        "Set up" or "Not now" can never be read as agreeing to it.
      */}
      {cloudOffer ? (
        <div
          data-testid="voice-cloud-offer"
          role="group"
          aria-label={studioT("studio.voice.cloudOffer.title", { provider: cloudOffer.label })}
          className="space-y-2 rounded-md border border-[var(--cv-border-subtle)] bg-[var(--cv-bg)] px-3 py-2"
        >
          <div className="flex gap-2 text-xs text-[var(--codevalanche-neutral-700)]">
            <Warning className="mt-1 size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
            <div className="space-y-1">
              <p className="font-semibold text-[var(--codevalanche-neutral-900)]">
                {studioT("studio.voice.cloudOffer.title", { provider: cloudOffer.label })}
              </p>
              <p data-testid="voice-cloud-offer-warning">
                {studioT("studio.voice.cloudOffer.warning", { provider: cloudOffer.label })}
              </p>
              {cloudOfferState === "failed" ? (
                <p role="alert" data-testid="voice-cloud-offer-failed" className="text-[var(--cv-danger)]">
                  {studioT("studio.voice.cloudOffer.failed")}
                </p>
              ) : null}
            </div>
          </div>
          <div className="flex justify-end">
            <Button
              variant="outline"
              size="sm"
              type="button"
              data-testid="voice-cloud-offer-accept"
              aria-busy={cloudOfferState === "saving"}
              onClick={acceptCloudOffer}
            >
              {studioT("studio.voice.cloudOffer.accept", { provider: cloudOffer.label })}
            </Button>
          </div>
        </div>
      ) : null}

      <p
        data-testid="voice-install-accuracy"
        className="text-xs text-[var(--cv-fg-muted)]"
      >
        {copy.accuracyNote}
      </p>

      <DialogFooter className="gap-2 sm:justify-end">
        <Button
          variant="outline"
          size="sm"
          type="button"
          data-testid="voice-install-dismiss"
          onClick={() => input.onDismiss()}
        >
          {copy.secondaryActionLabel}
        </Button>
        <Button
          size="sm"
          type="button"
          data-testid="voice-install-settings-link"
          onClick={() => {
            // A BUTTON, NOT A LINK, and that is the fix for a real dead end.
            //
            // Settings is a client-side dialog. `/studio/settings` exists only
            // to redirect old bookmarks back to `/studio`, and it drops the
            // fragment on the way — so the obvious anchor href landed the user
            // on the studio with the dialog shut and nothing explaining why.
            // The click looked like it had simply done nothing.
            //
            // A host may still own the flow; when it does not, Codevalanche opens
            // its own Settings at the dictation block. Either way the button
            // does something, which a link to a redirect did not.
            if (openSettings) {
              openSettings()
            } else {
              openCodevalancheVoiceSettings()
            }
            input.onNavigate?.()
          }}
        >
          {copy.primaryActionLabel}
        </Button>
      </DialogFooter>
    </div>
  )
}
