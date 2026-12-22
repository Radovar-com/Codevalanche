"use client"

import { useEffect, useState } from "react"
import { Warning } from "@/components/ui/icons"
import { readCodevalancheRemotePcsClient, type CodevalancheRemotePcRow } from "@/lib/desktop/codevalancheRemotePcs"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"

// Recovered IDs identify neither a conversation nor a draft. Keep only the
// notice at profile level, separate from the current chat's Send again flow.
async function readNotice(pcId: string) {
  const result = await readCodevalancheRemotePcsClient()?.pendingCommands(pcId)
  if (!result?.ok) return "settings.remotePcs.commandsUnavailable"
  const pending = result.commands.filter(({ kind }) => kind === "send" || kind === "stop")
  if (!pending.length) return null
  if (pending.length > 1) return "settings.remotePcs.unconfirmedCommands"
  return pending[0].kind === "send" ? "settings.remotePcs.unconfirmedSend" : "settings.remotePcs.unconfirmedStop"
}

export function CodevalancheStudioRemotePcNotice({ pc, selectedId }: {
  pc: CodevalancheRemotePcRow
  selectedId: string | null
}) {
  const [notice, setNotice] = useState<Awaited<ReturnType<typeof readNotice>>>(null)
  useEffect(() => {
    let active = true
    void readNotice(pc.id).then(key => { if (active) setNotice(key) })
    return () => { active = false }
  }, [pc.id])

  if (!notice || (selectedId && pc.id !== selectedId)) return null
  return (
    <p role="status" className="flex items-start gap-1.5 px-2 py-1 text-platform-caption text-[var(--cv-fg-secondary)]">
      <Warning aria-hidden className="mt-0.5 size-[var(--cv-icon)] shrink-0 text-[var(--cv-warning)]" />
      <span className="min-w-0 [overflow-wrap:anywhere]">{settingsT(notice, { name: pc.name })}</span>
    </p>
  )
}
