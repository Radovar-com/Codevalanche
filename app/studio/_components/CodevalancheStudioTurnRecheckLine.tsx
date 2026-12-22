"use client"

import { useEffect, useState } from "react"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization.ts"
import { recheckTurn, type TurnRecheck } from "./agentTurnJournalClient.ts"

/**
 * One plain sentence that ends the answer, in the answer's own type (no
 * box, button or badge). It says only what the two runs
 * showed. While they run, and when they show nothing, there is no line.
 */
export function CodevalancheStudioTurnRecheckLine({ workspaceId, runId }: { workspaceId: string; runId: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const [found, setFound] = useState<TurnRecheck | null>(null)
  useEffect(() => {
    const request = new AbortController()
    void recheckTurn(workspaceId, runId, request.signal).catch(() => null)
      .then(result => { if (!request.signal.aborted) setFound(result) })
    return () => request.abort()
  }, [workspaceId, runId])
  if (!found) return null
  return <p dir="auto" data-testid="turn-recheck" className="mt-[var(--cv-chat-gap-block)] break-words text-platform-body leading-[calc(22/14)] text-[var(--cv-fg)]">
    {t(found.fixed ? "studio.turnRecheck.fixed" : "studio.turnRecheck.both", { name: found.name })}
  </p>
}
