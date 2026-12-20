"use client"

import { useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import type { CodevalancheTimePresentation } from "@/lib/localization/codevalancheTimeFormat"
import { AI_CONNECTION_COPY_CLASS } from "./aiConnectionsPresentation"
import {
  aiConnectionSavedResetMessage, consumeAiConnectionSavedReset, createAiConnectionSavedResetKeys, describeAiConnectionSavedResetConfirmation,
  type AiConnectionSavedReset, type AiConnectionSavedResetOutcome, type AiConnectionSavedResets as SavedResets,
} from "./aiConnectionSavedResetsModel"

/**
 * The "Saved resets" block of a Codex subscription's limits (approved mockup,
 * screen 1). One row per reset, each with the same Use button. Use asks first;
 * after Codex answers, the page says what happened and reads the limits again.
 */
export function AiConnectionSavedResets({ resets, presentation, fetchImpl, onUsed }: {
  resets: SavedResets
  presentation: CodevalancheTimePresentation
  fetchImpl: typeof fetch
  /** Reads the limits again; called after every definite answer. */
  onUsed: () => void
}) {
  const keys = useRef(createAiConnectionSavedResetKeys())
  const [choosing, setChoosing] = useState<AiConnectionSavedReset | null>(null)
  const [pending, setPending] = useState(false)
  const [failed, setFailed] = useState(false)
  const [outcome, setOutcome] = useState<Exclude<AiConnectionSavedResetOutcome, "failed"> | null>(null)
  const block = useRef<HTMLElement>(null)
  const confirm = choosing ? describeAiConnectionSavedResetConfirmation(choosing, resets.count, t, presentation) : null
  async function use(reset: AiConnectionSavedReset) {
    if (pending) return
    const key = keys.current.keyFor(reset.id)
    setPending(true); setFailed(false)
    const answer = await consumeAiConnectionSavedReset(fetchImpl, reset.id, key)
    keys.current.settle(reset.id, answer)
    setPending(false)
    // A failure keeps the question open, so trying again sends the same key.
    if (answer === "failed") { setFailed(true); return }
    setChoosing(null); setOutcome(answer); onUsed()
  }
  return <section ref={block} className="min-w-0 space-y-2" data-testid="ai-connection-saved-resets" aria-label={t("settings.aiConnections.savedResetsTitle")}>
    <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
      <h5 className="text-platform-body-lg cv-ai-type-caption font-semibold">{t("settings.aiConnections.savedResetsTitle")}</h5>
      <span className={AI_CONNECTION_COPY_CLASS}>{t("settings.aiConnections.savedResetsHint")}</span>
    </div>
    <ul className="min-w-0 space-y-1">
      {resets.rows.map(reset => <li key={reset.id} className="flex min-h-[max(var(--cv-control-lg),44px)] sm:min-h-[var(--cv-control-lg)] min-w-0 items-center justify-between gap-3 rounded-cv-panel bg-[var(--cv-surface-hover)] px-3 py-2"
        data-testid="ai-connection-saved-reset">
        <span className="min-w-0 flex-1">
          <span className="block truncate text-platform-body-lg cv-ai-type-caption font-medium">{reset.title}</span>
          {reset.datesText ? <span className={AI_CONNECTION_COPY_CLASS + " block"}>{reset.datesText}</span> : null}
        </span>
        {/* Every Use looks the same: the person picks, the page highlights none. */}
        <Button variant="outline" className="min-h-[max(var(--cv-control-lg),44px)] sm:min-h-[var(--cv-control-lg)] shrink-0 rounded-cv-control text-platform-body-lg cv-ai-type-caption" data-reset-id={reset.id}
          onClick={() => { setFailed(false); setOutcome(null); setChoosing(reset) }}>{t("settings.aiConnections.savedResetUse")}</Button>
      </li>)}
    </ul>
    {outcome ? <p role="status" className={AI_CONNECTION_COPY_CLASS} data-testid="ai-connection-saved-reset-outcome" data-outcome={outcome}>{t(aiConnectionSavedResetMessage(outcome))}</p> : null}
    <ConfirmDialog open={Boolean(choosing)} onOpenChange={open => { if (!open) { setChoosing(null); setFailed(false) } }}
      title={confirm?.title ?? ""} description={confirm?.body}
      objectName={choosing ? [choosing.title, choosing.datesText].filter(Boolean).join(" · ") : undefined}
      confirmLabel={t("settings.aiConnections.savedResetConfirm")} cancelLabel={t("settings.aiConnections.savedResetNotNow")}
      destructive={false} isPending={pending} error={failed ? t(aiConnectionSavedResetMessage("failed")) : null}
      onConfirm={() => { if (choosing) void use(choosing) }} returnFocusFallback={() => block.current} testId="ai-connection-saved-reset-confirmation" />
  </section>
}
