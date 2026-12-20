"use client"

import { Input } from "@/components/ui/input"
import { useState } from "react"
import { Ban, Check, Download, ShieldQuestion } from "@/components/ui/icons"

import { Spinner } from "@/app/_components/Spinner"
import type { CodevalancheDesktopBrowserConsentDecision } from "@/lib/desktop/codevalancheDesktopBrowserConsent"
import type { CodevalancheDesktopBrowserConsentAnswerFailure } from "@/lib/desktop/codevalancheDesktopBrowserConsentWatch"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheResponseTimelinePart } from "./codevalancheResponseTimelineModel"
import { TimelineButton } from "./CodevalancheResponseTimelinePrimitives"
import { CodevalancheStudioDecisionCard } from "./CodevalancheStudioDecisionCard"
import {
  codevalancheStudioBrowserConsentWatch,
  describeCodevalancheBrowserConsentAnswerFailure,
  formatCodevalancheBrowserConsentRemaining,
  useCodevalancheBrowserConsentDeadline,
} from "./codevalancheStudioBrowserConsentWatch"

const BROWSER_CONSENT_DECISIONS: readonly {
  decision: CodevalancheDesktopBrowserConsentDecision
  labelKey:
    | "studio.remaining.browserConsentAllowOnce"
    | "studio.remaining.browserConsentAllowAlways"
    | "studio.remaining.browserConsentBlock"
    | "studio.remaining.browserConsentBlockAlways"
}[] = [
  { decision: "allow_once", labelKey: "studio.remaining.browserConsentAllowOnce" },
  { decision: "allow_always", labelKey: "studio.remaining.browserConsentAllowAlways" },
  { decision: "block_once", labelKey: "studio.remaining.browserConsentBlock" },
  { decision: "block_always", labelKey: "studio.remaining.browserConsentBlockAlways" },
]

/**
 * A question from the agent's built-in browser, in the conversation that asked
 * (owner decision 2026-09-23: "ca în Claude"). It uses the same compact card
 * as the other approvals. The run waits for the person's answer.
 *
 * The four answers are the Browser panel banner's. "Always allow" and "Always
 * block" are remembered for the site in Settings > Browser by the consent
 * route; the other two answer only this run. A download prompt that asked for
 * a folder carries the folder field, exactly as the banner does.
 *
 * #198: a question the run asked waits until it is answered or the run ends,
 * and shows no clock. One that has a deadline shows it ("Expires in 1:59") and
 * reads "expired" once it passes; an answer that arrives too late says why.
 */
export function BrowserConsentRow({
  part,
  pendingAction,
  onRunAction,
  onDecide,
  readAnswerFailure = codevalancheStudioBrowserConsentWatch.readAnswerFailure,
}: {
  part: Extract<CodevalancheResponseTimelinePart, { kind: "browser-consent" }>
  pendingAction: string | null
  onRunAction: (key: string, action: () => void | Promise<void>) => void
  /** Resolves false when the answer did not reach the waiting tool. */
  onDecide: (decision: CodevalancheDesktopBrowserConsentDecision, saveDirectory: string | null) => Promise<boolean>
  /** #198: why an answer that resolved false did not arrive (the shared watch by default). */
  readAnswerFailure?: (requestId: string) => CodevalancheDesktopBrowserConsentAnswerFailure | null
}) {
  const request = part.request
  const [saveDirectory, setSaveDirectory] = useState(request.defaultDirectory)
  const [failure, setFailure] = useState<CodevalancheDesktopBrowserConsentAnswerFailure | null>(null)
  const deadline = useCodevalancheBrowserConsentDeadline(request.expiresAt)
  const expired = deadline.kind === "expired"
  const isDownload = request.kind === "download"
  const asksForFolder = isDownload && request.askWhereToSave
  const message = isDownload
    ? studioT("studio.remaining.browserConsentDownload", { filename: request.filename, origin: request.origin })
    : studioT("studio.remaining.browserConsentOpenSite", { origin: request.origin })
  const actionKey = (decision: CodevalancheDesktopBrowserConsentDecision) => `${part.id}:${decision}`

  function answer(decision: CodevalancheDesktopBrowserConsentDecision) {
    const allows = decision === "allow_once" || decision === "allow_always"
    const directory = asksForFolder && allows ? saveDirectory.trim() || null : null
    onRunAction(actionKey(decision), async () => {
      setFailure(null)
      const ok = await onDecide(decision, directory)
      if (!ok) setFailure(readAnswerFailure(request.id) ?? "not_delivered")
    })
  }

  return (
    <CodevalancheStudioDecisionCard placement="conversation" role="group" title={message} icon={isDownload ? <Download /> : <ShieldQuestion />}
      waiting={expired ? undefined : studioT("studio.core.waitingForYourApproval")}
      data-testid="codevalanche-browser-consent-row" data-consent-kind={request.kind}>
      <p className="cv-decision-detail text-[var(--cv-fg-secondary)]" dir="ltr">{request.url}</p>
      {deadline.kind === "counting" ? (
        <p data-testid="codevalanche-browser-consent-row-deadline" className="cv-decision-detail tabular-nums text-[var(--cv-fg-muted)]">
          {studioT("studio.approval.expiresIn", { time: formatCodevalancheBrowserConsentRemaining(deadline.remainingMs) })}
        </p>
      ) : null}
      {asksForFolder ? (
        <label className="cv-decision-detail grid gap-1 text-[var(--cv-fg-secondary)]">
          {studioT("studio.remaining.browserConsentSaveFolder")}
          <Input
            data-testid="codevalanche-browser-consent-row-save-directory"
            value={saveDirectory}
            onChange={(event) => setSaveDirectory(event.target.value)}
            className="h-8 px-2 font-mono text-platform-caption"
          />
        </label>
      ) : null}
      <p className="cv-decision-detail text-[var(--cv-fg-muted)]">
        {studioT("studio.remaining.browserConsentRememberHint")}
      </p>
      {failure || expired ? (
        <p role="alert" className="cv-decision-detail text-[var(--cv-danger)]">
          {studioT(describeCodevalancheBrowserConsentAnswerFailure(failure ?? "expired"))}
        </p>
      ) : null}
      <div className="cv-decision-actions">
        {BROWSER_CONSENT_DECISIONS.map(({ decision, labelKey }, index) => {
          const busy = pendingAction === actionKey(decision)
          const allows = decision === "allow_once" || decision === "allow_always"
          return (
            <TimelineButton
              key={decision}
              active={index === 0}
              busy={busy}
              disabled={Boolean(pendingAction) || expired}
              onClick={() => answer(decision)}
            >
              {busy ? <Spinner size="sm" /> : allows ? <Check className="size-[var(--cv-icon)]" /> : <Ban className="size-[var(--cv-icon)]" />}
              {studioT(labelKey)}
            </TimelineButton>
          )
        })}
      </div>
    </CodevalancheStudioDecisionCard>
  )
}
