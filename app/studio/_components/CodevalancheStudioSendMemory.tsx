"use client"

import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import { SETTINGS_GROUP_TITLE_CLASS, SETTINGS_ROW_DESCRIPTION_CLASS } from "@/lib/ui/settings-layout-styles"
import { requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel.ts"
import { useCodevalancheStudioProjectsView } from "./useCodevalancheStudioProjectsView.ts"

type SendMemoryOutcome = "received" | "unconfirmed" | "refused" | "not_working"
type SentMemory = { agentId: string; title: string; outcome: SendMemoryOutcome }
const SAID = {
  received: "studio.coordinator.sendMemory.received", unconfirmed: "studio.coordinator.sendMemory.unconfirmed",
  refused: "studio.coordinator.sendMemory.refused", not_working: "studio.coordinator.sendMemory.notWorking",
} as const satisfies Record<SendMemoryOutcome, CodevalancheStudioLocaleKey>
const nothing = () => {}

/**
 * F08: who works now with an earlier version of the instructions and rules, and sending them the current one. The owner
 * picks who gets it; each delivery says its own result, and nobody is started for it. Nothing shows while all are up to date;
 * who has an earlier version being unknown is said, never taken for that.
 * `saved`: what the memory screen read last; another value means the memory may have changed.
 */
export function CodevalancheStudioSendMemory({ workspaceId, saved }: { workspaceId: string; saved: unknown }) {
  const { t } = useCodevalancheStudioLocalization()
  const { data, failed, reload } = useCodevalancheStudioProjectsView({ workspaceId, view: "start", enabled: true, onAuthorizationFailure: nothing })
  const [left, setLeft] = useState<ReadonlySet<string>>(new Set()), [sent, setSent] = useState<SentMemory[]>([])
  const [work, setWork] = useState<"idle" | "busy" | "failed">("idle")
  const read = useRef(saved)
  useEffect(() => {
    if (read.current === saved) return
    read.current = saved; setSent([]); setLeft(new Set()); setWork("idle"); void reload()
  }, [saved, reload])
  const earlier = data?.earlier ?? []
  const said = new Map(sent.map(row => [row.agentId, row]))
  const rows = [...earlier, ...sent.filter(row => !earlier.some(agent => agent.agentId === row.agentId)).map(row => ({ ...row, working: false, known: true }))]
  if (!rows.length && !failed && !data?.partialRows) return null
  // An unconfirmed one may have it already: it is asked about by itself, never sent a second time.
  const canGet = data?.partialRows ? [] : earlier.filter(agent => agent.working && said.get(agent.agentId)?.outcome !== "unconfirmed")
  const chosen = canGet.filter(agent => !left.has(agent.agentId))
  const send = async () => {
    if (work === "busy" || data?.partialRows) return
    setWork("busy")
    try {
      const answer = await requestCodevalancheStudioProjectsAction(workspaceId, { action: "send_memory", agents: chosen.map(agent => agent.agentId) })
      const outcomes = answer.sent as { agentId: string; outcome: SendMemoryOutcome }[]
      setSent(before => [...before.filter(row => !outcomes.some(next => next.agentId === row.agentId)),
        ...outcomes.flatMap(next => { const agent = chosen.find(row => row.agentId === next.agentId); return agent ? [{ ...next, title: agent.title }] : [] })])
      setWork("idle")
    } catch { setWork("failed") }
    void reload()
  }
  return <section data-testid="send-memory" className="min-w-0 space-y-2" aria-labelledby="send-memory-title">
    <h3 id="send-memory-title" className={SETTINGS_GROUP_TITLE_CLASS}>{t("studio.coordinator.sendMemory.title")}</h3>
    {data?.partialRows ? <p role="status">{t("studio.remaining.partial")}</p> : null}
    {canGet.length ? <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.coordinator.sendMemory.detail")}</p> : null}
    {failed ? <div className="grid justify-items-start gap-2" data-testid="send-memory-unread"><p role="alert">{t("studio.projects.errors.failed")}</p>
      <Button type="button" variant="outline" size="sm" onClick={() => void reload()}>{t("studio.core.tryAgain")}</Button></div> : null}
    <ul className="grid max-h-64 gap-1 overflow-y-auto text-platform-label" aria-live="polite">{rows.map(row => {
      const outcome = said.get(row.agentId)?.outcome ?? (row.working ? null : "not_working"), title = <bdi className="min-w-0 truncate" title={row.title}>{row.title}</bdi>
      const says = outcome ? SAID[outcome] : row.known === false ? "studio.coordinator.sendMemory.versionUnknown" : null
      const result = says ? <span className="shrink-0 text-[var(--cv-fg-muted)]">{t(says)}</span> : null
      return <li key={row.agentId} data-outcome={outcome ?? undefined} className="flex min-h-8 min-w-0 flex-wrap items-center gap-x-3">
        {canGet.some(agent => agent.agentId === row.agentId) ? <label className="ui-hover-surface flex min-h-8 min-w-0 flex-1 items-center gap-2 rounded-cv-panel px-2">
          <Checkbox checked={!left.has(row.agentId)} onChange={() => setLeft(now => { const next = new Set(now); if (!next.delete(row.agentId)) next.add(row.agentId); return next })} />{title}</label>
          : <span className="flex min-w-0 flex-1 px-2">{title}</span>}{result}</li>
    })}</ul>
    {chosen.length ? <Button type="button" size="sm" data-testid="send-memory-send" aria-busy={work === "busy" || undefined} onClick={() => void send()}>{t("studio.coordinator.sendMemory.send")}</Button> : null}
    {work === "failed" ? <p role="alert">{t("studio.coordinator.sendMemory.failed")}</p> : null}
  </section>
}
