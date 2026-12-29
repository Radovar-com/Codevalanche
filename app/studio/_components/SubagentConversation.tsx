"use client"

import { useState, useSyncExternalStore, type ReactNode } from "react"
import { ArrowUp, Square } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { controlSubagent } from "@/lib/agent/codevalancheSubagentControlClient"
import type { CodevalancheAgentRunStepsSnapshot } from "@/lib/agent/codevalancheAgentRunStepModel"
import { CodevalancheStudioPaneHeader, CodevalancheStudioPaneTitle } from "./CodevalancheStudioPaneChrome"
import { AgentRunNarrationRow, AgentRunStepRow } from "./CodevalancheAgentRunSteps"
import { AgentDot } from "./CodevalancheSubagentGroupRow"
import { useCodevalancheSubagentTranscript } from "./codevalancheSubagentTranscriptStore"
import { readStudioEngineRun } from "./codevalancheStudioEngineState"
import type { CodevalancheSubagentView } from "./codevalancheSubagentPresentation"
import type { Correspondence, Pane } from "./SubagentPaneContext"

function AgentMessages({snapshot, sent, runId}: {
  snapshot?: CodevalancheAgentRunStepsSnapshot | null
  sent: Correspondence["sent"]
  runId: string | null
}) {
  const [expanded, setExpanded] = useState<string | null>(null)
  const rows: ReactNode[] = []
  const steps = snapshot?.steps ?? []
  const positions = new Map(steps.map((step, index) => [step.id, index]))
  const messages = new Map<number, ReactNode[]>()
  function place(index: number, node: ReactNode) {
    const group = messages.get(index) ?? []
    group.push(node)
    messages.set(index, group)
  }
  const echoed = new Set<string>()
  for (const item of snapshot?.narration ?? []) {
    if (item.kind === "steer" && item.messageId && item.text.trim()) echoed.add(item.messageId)
    const position = item.beforeStepId ? positions.get(item.beforeStepId) ?? 0 : steps.length
    place(position, <AgentRunNarrationRow key={item.id} narration={item.kind === "steer" ? {...item, messageId: undefined} : item} />)
  }
  for (const letter of sent) {
    if (echoed.has(letter.messageId)) continue
    const index = Math.max(0, Math.min(steps.length, letter.beforeStep - (snapshot?.omittedStepCount ?? 0)))
    place(index, <AgentRunNarrationRow key={letter.messageId}
      narration={{id: letter.messageId, kind: "steer", beforeStepId: null, text: letter.message}} />)
  }
  steps.forEach((step, index) => {
    rows.push(...(messages.get(index) ?? []))
    rows.push(<AgentRunStepRow key={step.id} step={step} runId={runId} open={expanded === step.id}
      onToggle={id => setExpanded(current => current === id ? null : id)} />)
  })
  rows.push(...(messages.get(steps.length) ?? []))
  return rows.length ? <ol className="[&_p]:[unicode-bidi:plaintext]" aria-label={studioT("studio.steps.listLabel")}>{rows}</ol> : null
}

export function SubagentConversation({pane, view, runId, controls, back, parentEnded}: {
  pane: Pane
  view: CodevalancheSubagentView
  runId: string | null
  parentEnded?: boolean
  controls: ReactNode
  back: ReactNode
}) {
  const {childId} = view
  const working = view.status === "working"
  const {transcript, loadState} = useCodevalancheSubagentTranscript(runId, childId, {watching: working, parentEnded})
  const key = JSON.stringify([pane.scope, runId, childId])
  const drafts = pane.drafts
  const read = () => drafts.read(key)
  const {draft, sent, delivery} = useSyncExternalStore(drafts.subscribe, read, read)
  const live = () => working && view.source === "codex_app_server" && !!runId && !parentEnded
    && (!transcript || transcript.status === "working")
    && readStudioEngineRun(runId)?.subagents?.fold?.canControl(childId)
  const available = live() && delivery !== "finished" && delivery !== "unknown" && delivery !== "stopping"
  const steps = transcript?.steps
  async function send(action: "stop" | "message") {
    const current = read()
    const message = current.draft.trim()
    if (!available || !live() || !runId || current.delivery === "pending" || current.delivery === "stopping" || current.delivery === "finished" || current.delivery === "unknown"
      || (action === "message" && !message)) return
    const messageId = crypto.randomUUID?.() ?? Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-")
    drafts.update(key, {delivery: "pending"})
    const result = await controlSubagent(runId, childId, action === "message" ? {action, message, messageId} : {action})
    if (result !== "accepted") drafts.update(key, {delivery: result})
    else if (action === "stop") drafts.update(key, {delivery: "stopping"})
    else drafts.update(key, {draft: "", delivery: undefined, sent: [
      ...current.sent, {message, messageId, beforeStep: steps?.totalStepCount ?? steps?.steps.length ?? 0},
    ]})
  }
  const task = transcript?.prompt
  const report = transcript?.report || view.resultPreview
  const empty = !task && !report && !steps?.steps.length && !steps?.narration.length && !transcript?.progress && !sent.length
  const pending = delivery === "pending"
  return <>
    <CodevalancheStudioPaneHeader controls={controls}>
      {back}
      <AgentDot status={delivery === "finished" ? "finished" : view.status} />
      <CodevalancheStudioPaneTitle><bdi>{view.label}</bdi></CodevalancheStudioPaneTitle>
      {available ? <Button type="button" size="xs" variant="outline" className="ms-auto" disabled={pending}
        data-testid="codevalanche-subagent-stop" onClick={() => void send("stop")}>
        <Square aria-hidden />{studioT("studio.core.runningStop")}
      </Button> : null}
    </CodevalancheStudioPaneHeader>
    <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4 text-platform-body text-[var(--cv-fg)] [overflow-wrap:anywhere]">
      {task ? <p dir="auto" className="whitespace-pre-wrap text-[var(--cv-fg-muted)]">{task}</p> : null}
      {steps?.omittedStepCount ? <p>{studioT("studio.steps.omittedSteps", {count: steps.omittedStepCount})}</p> : null}
      <AgentMessages snapshot={steps} sent={sent} runId={runId} />
      {transcript?.progress ? <p dir="auto">{transcript.progress}</p> : null}
      {report ? <p dir="auto" className="whitespace-pre-wrap">{report}</p> : null}
      {empty ? <p role="status">{studioT(loadState === "error" ? "studio.steps.loadFailed"
        : loadState === "missing" || !runId ? "studio.core.subagentNoRecord" : !transcript ? "studio.steps.loading"
          : working ? "studio.core.subagentNothingYet" : "studio.core.subagentNothingToShow")}</p> : null}
    </div>
    {delivery === "finished" || delivery === "failed" || delivery === "unknown" ?
      <p role="status" className="px-4 py-1 text-platform-caption text-[var(--cv-fg-muted)]">
        {studioT(delivery === "finished" ? "studio.core.subagentFinished" : "studio.core.subagentControlFailed")}
      </p> : null}
    {available ? <form className="mx-3 mb-3 flex items-center gap-2 rounded-cv-surface border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-2 ps-3 focus-within:border-[var(--ui-border-strong)]"
      onSubmit={event => {event.preventDefault(); void send("message")}}>
      <Input variant="bare" dir="auto" maxLength={1000} value={draft} readOnly={pending}
        data-testid="codevalanche-subagent-message-input" aria-label={studioT("studio.subagents.message")}
        placeholder={"\u2068" + studioT("studio.subagents.message") + "\u2069"} onChange={event => drafts.update(key, {draft: event.currentTarget.value})}
        className="min-w-0 flex-1 text-platform-body text-[var(--cv-fg)] outline-none" />
      <Button type="submit" size="icon-composer" aria-label={studioT("studio.core.sendMessage")} disabled={pending || !draft.trim()}>
        <ArrowUp aria-hidden className="size-[var(--cv-icon)]" />
      </Button>
    </form> : draft ? <p className="m-3 whitespace-pre-wrap break-words text-platform-caption">{draft}</p> : null}
    {transcript?.model ? <p className="mx-4 mb-3 truncate text-platform-caption text-[var(--cv-fg-muted)]">{transcript.model}</p> : null}
  </>
}
