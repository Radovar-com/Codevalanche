// One small floating bar on a page or a board (Pages wave 2): the person asks the agent for a change
// right there, for the page or the selected frames, without going back to the chat. It uses the
// conversation's own send door; for an agent that takes only typed words it fills the message box.
"use client"
import { useContext, useEffect, useState } from "react"
import { ArrowUp } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { Textarea } from "@/components/ui/textarea"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { PageAgentTurnContext } from "./CodevalancheStudioPageAgentTurn"
import type { PageCommentSend } from "./CodevalancheStudioPageComments"

const MAX = 4000

/** The person's words, then one `- page:` / `- board:` line per target, the keys a page-comment turn uses. */
export function buildPageAskPrompt(text: string, targets: readonly { key: "page" | "board"; address: string }[]) {
  const words = text.trim().slice(0, MAX)
  return [words, targets.map(target => `- ${target.key}: ${target.address}`).join("\n")].filter(Boolean).join("\n\n")
}

export function CodevalancheStudioPageAskBar({ targets, targetName, send, compose, workingKey }: {
  targets: readonly { key: "page" | "board"; address: string }[]
  /** What the request is about, as the person reads it (the page title, or the selected frame). */
  targetName: string
  send?: PageCommentSend
  compose?: (text: string) => void
  /** Changes when the agent's answer arrives (a new version): the "working" note then goes away. */
  workingKey: unknown
}) {
  const [text, setText] = useState("")
  const [state, setState] = useState<"idle" | "sending" | "refused" | {
    key: unknown; turnId: string; workspaceId: string; conversationId: string
  }>("idle")
  const activity = useContext(PageAgentTurnContext)
  // Admission may mean queued. A different run in this conversation must never light this indicator.
  const working = typeof state === "object" && state.key === workingKey && activity?.activeId === state.turnId
    && state.conversationId === activity.conversationId && state.workspaceId === activity.workspaceId
  useEffect(() => {
    if (typeof state === "object" && state.key !== workingKey) setState("idle")
  }, [workingKey, state])
  if (!send && !compose) return null
  async function submit() {
    const words = text.trim()
    if (!words || state === "sending") return
    const prompt = buildPageAskPrompt(words, targets)
    if (compose) { compose(prompt); setText(""); return }
    setState("sending")
    const verdict = await send!(prompt).catch(() => false as const)
    if (!verdict || !verdict.accepted) { setState("refused"); return }
    setText("")
    setState(activity && verdict.turnId ? { key: workingKey, turnId: verdict.turnId,
      workspaceId: activity.workspaceId, conversationId: activity.conversationId } : "idle")
  }
  const placeholder = t("studio.artifacts.askPlaceholder", { target: targetName })
  return <div data-testid="page-ask-bar" className="pointer-events-none absolute inset-x-0 bottom-3 z-20 flex flex-col items-center gap-1 px-3">
    {(working || state === "refused") && <p role="status" data-testid="page-ask-status"
      className="pointer-events-auto rounded-full bg-[var(--ui-bg-surface)] px-3 py-1 text-platform-caption text-[var(--ui-text-muted)] shadow-sm ring-1 ring-[var(--ui-border-subtle)]">
      {working ? <><span aria-hidden className="me-1.5 inline-block size-1.5 animate-pulse rounded-full bg-[var(--ui-brand-accent)] align-middle" />{t("studio.artifacts.agentWorking")}</> : t("studio.artifacts.sendRefused")}
    </p>}
    <form className="pointer-events-auto flex w-full max-w-xl items-end gap-1 rounded-[var(--ui-radius-xl)] bg-[var(--ui-bg-surface)] p-1.5 shadow-md ring-1 ring-[var(--ui-border-subtle)]"
      onPointerDown={event => event.stopPropagation()} onSubmit={event => { event.preventDefault(); void submit() }}>
      <Textarea aria-label={placeholder} placeholder={placeholder} rows={1} maxLength={MAX} value={text} readOnly={state === "sending"}
        className="max-h-32 min-h-8 flex-1 resize-none border-0 bg-transparent px-2 py-1.5 text-platform-body shadow-none [field-sizing:content] focus-visible:ring-0"
        onChange={event => { setText(event.target.value); if (state === "refused") setState("idle") }}
        onKeyDown={event => {
          event.stopPropagation()
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit() }
        }} />
      {text.trim() && <Button type="submit" size="icon" aria-label={t(compose ? "studio.artifacts.agentDraft" : "studio.artifacts.sendToAgent")}
        className="size-8 shrink-0 rounded-full"><ArrowUp /></Button>}
    </form>
  </div>
}
