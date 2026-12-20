"use client"

import { useEffect, useRef, useState } from "react"
import { CloudOff } from "@/components/ui/icons"

import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { Button } from "@/components/ui/button"
import type { CodevalancheChatModelOption } from "./codevalancheStudioModelPickerCatalog"
import {
  decideCodevalancheContinueLocalOffer,
  resolveCodevalancheContinueLocalCandidate,
  readCodevalancheContinueLocalGate,
  subscribeCodevalancheContinueLocalFailure,
  type CodevalancheContinueLocalOffer,
} from "./codevalancheStudioContinueLocalOfferModel"

// Runs are server-unique; keep dismissal across panel remounts in this window.
const offeredRuns = new Set<string>()

/**
 * W7-CONT-LOCAL: the "Continue locally?" question under a conversation whose
 * cloud provider was down. Never acts on its own: "Continue locally" selects
 * the named local model for this conversation, exactly as the model picker
 * would; the next turn's handoff carries the conversation to it. "Not now"
 * only closes the question. See `codevalancheStudioContinueLocalOfferModel.ts`.
 */
export function CodevalancheStudioContinueLocalOffer(input: {
  workspaceId: string | null
  conversationId: string
  options: readonly CodevalancheChatModelOption[]
  selectedChatModelId: string
  onSelectChatModelId: (id: string) => void
}) {
  const [offer, setOffer] = useState<CodevalancheContinueLocalOffer | null>(null)
  const gateSequence = useRef(0)
  const pendingRuns = useRef(new Set<string>())
  const latest = useRef(input)
  latest.current = input

  useEffect(() => {
    let alive = true
    const unsubscribe = subscribeCodevalancheContinueLocalFailure((failure) => {
      const current = latest.current
      if (failure.workspaceId !== current.workspaceId || failure.conversationId !== current.conversationId) return
      const key = failure.runId ? JSON.stringify([failure.workspaceId, failure.conversationId, failure.runId]) : null
      if (key && (offeredRuns.has(key) || pendingRuns.current.has(key))) return
      if (key) pendingRuns.current.add(key)
      const sequence = ++gateSequence.current
      void readCodevalancheContinueLocalGate().then((gateEnabled) => {
        if (!alive || sequence !== gateSequence.current) return
        const now = latest.current
        if (failure.workspaceId !== now.workspaceId || failure.conversationId !== now.conversationId) return
        const next = decideCodevalancheContinueLocalOffer({ failure, options: now.options, gateEnabled })
        if (next && key) {
          if (offeredRuns.size >= 256) offeredRuns.delete(offeredRuns.values().next().value!)
          offeredRuns.add(key)
        }
        setOffer(next)
      }).finally(() => { if (key) pendingRuns.current.delete(key) })
    })
    return () => { alive = false; unsubscribe() }
  }, [])

  // The question belongs to this conversation and to the model that failed:
  // another conversation, or another model chosen meanwhile, closes it.
  const stale = offer !== null && (
    offer.workspaceId !== input.workspaceId
    || offer.conversationId !== input.conversationId
    || resolveCodevalancheContinueLocalCandidate(input.options.filter(option => option.id === offer.localModel.id)) === null
    || (input.selectedChatModelId !== "" && input.selectedChatModelId !== offer.failedModelId)
  )
  useEffect(() => { if (stale) setOffer(null) }, [stale])
  if (!offer || stale) return null

  return (
    <div
      role="status"
      data-testid="studio-continue-local-offer"
      className="mx-3 mb-2 flex flex-wrap items-start gap-2 rounded-[var(--cv-radius-control)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] px-2 py-2 text-platform-caption text-[var(--cv-fg-secondary)]"
    >
      <CloudOff aria-hidden="true" className="mt-1 size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />
      <span className="min-w-0 flex-1">
        <span className="block text-[var(--cv-fg)]">{studioT("studio.continueLocal.question")}</span>
        <span className="mt-1 block text-[var(--cv-fg-muted)]">
          {studioT("studio.continueLocal.modelLabel")}{" "}
          <span data-testid="studio-continue-local-model" className="font-medium text-[var(--cv-fg-secondary)]">{offer.localModel.label}</span>
        </span>
        <span className="mt-1 block text-[var(--cv-fg-muted)]">{studioT("studio.continueLocal.detail")}</span>
      </span>
      <span className="flex shrink-0 items-center gap-1">
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          data-testid="studio-continue-local-accept"
          onClick={() => {
            const chosen = offer.localModel.id
            setOffer(null)
            input.onSelectChatModelId(chosen)
          }}
          className="min-h-[var(--cv-control-sm)] rounded-[var(--cv-radius-control)] px-2 py-0 font-medium text-[var(--cv-fg)] underline underline-offset-2 transition ui-hover-surface"
        >
          {studioT("studio.continueLocal.accept")}
        </Button>
        <Button
          variant="unstyled"
          size="unstyled"
          type="button"
          data-testid="studio-continue-local-dismiss"
          onClick={() => setOffer(null)}
          className="min-h-[var(--cv-control-sm)] rounded-[var(--cv-radius-control)] px-2 py-0 text-[var(--cv-fg-muted)] transition ui-hover-surface"
        >
          {studioT("studio.continueLocal.dismiss")}
        </Button>
      </span>
    </div>
  )
}
