"use client"

import { useCallback, useContext, useId, useLayoutEffect, useRef, useState, type MouseEvent, type RefObject } from "react"
import { Button } from "@/components/ui/button"
import { KeyRound } from "@/components/ui/icons"
import { hasCodevalancheAgentRunStatusCapability, readCodevalancheAgentStudioDisplayStatus } from "@/lib/agent/codevalancheAgentRunStatusTable"
import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS as column } from "./codevalancheStudioChatPanelShared"
import type { CodevalancheStudioChatPanelProps } from "./codevalancheStudioChatPanelProps"
import { AgentChatStopFeedbackContext } from "./containers/agentChatStopFeedback"
import { answerCustody, readCustody, validCustodySecret, type CustodyCard, type CustodyScope } from "./custodyBridge.ts"

type Chat = Pick<CodevalancheStudioChatPanelProps, "composerDraftStorageSubject" | "selectedWorkspace" | "conversationId" |
  "admittedDesktopRunId" | "isRunningAgent" | "desktopAgentProjection" | "readOnlyReason" | "recoveryContinuePending">

type CustodyOwner = Omit<CustodyScope, "runId">
type CustodyChoice = "allowed" | "declined"
type RequestIdentity = Pick<CustodyCard, "runId" | "requestId">
type CustodyVerdict = RequestIdentity & { status: CustodyChoice }

export function CustodyPrompt({ input }: { input: Chat }) {
  const { tenantId, userId } = input.composerDraftStorageSubject ?? {}
  const workspaceId = input.selectedWorkspace?.id
  const { conversationId } = input
  if (!tenantId || !userId || !workspaceId || !conversationId || isDraftWorkspaceConversationId(conversationId)) return null
  const owner = { tenantId, userId, workspaceId, conversationId }
  return <ConversationPrompt key={JSON.stringify(owner)} input={input} owner={owner} />
}

// Keep only the decision and its identity in this mounted conversation.
// Neither the active form nor the polling lease survives the end of the run.
function ConversationPrompt({ input, owner }: { input: Chat; owner: CustodyOwner }) {
  const stopping = useContext(AgentChatStopFeedbackContext)
  const [receipt, record] = useState<CustodyVerdict | null>(null)
  // An IPC confirmation may arrive after the run ends and removes its field.
  // The pending identity can acknowledge a click, never issue a new one.
  const pending = useRef<RequestIdentity | null>(null)
  useLayoutEffect(() => () => { pending.current = null }, [])
  const { admittedDesktopRunId: runId, desktopAgentProjection: projection } = input
  const projected = projection?.runId
  const changed = !!receipt && ((!!runId && runId !== receipt.runId) || (!!projected && projected !== receipt.runId))
  const running = useRef(input.isRunningAgent)
  useLayoutEffect(() => {
    const newRun = input.isRunningAgent && !running.current && !runId && !projected
    if (changed || newRun) record(null)
    if (newRun || (runId && pending.current?.runId !== runId) || (projected && pending.current?.runId !== projected)) {
      pending.current = null
    }
    running.current = input.isRunningAgent
  }, [changed, input.isRunningAgent, projected, runId])
  const visible = changed ? null : receipt
  const status = readCodevalancheAgentStudioDisplayStatus(projection)
  if (!input.isRunningAgent || input.readOnlyReason || input.recoveryContinuePending || !runId || stopping === runId ||
    (projection && (projection.runId !== runId || projection.cancellation?.requested ||
      !hasCodevalancheAgentRunStatusCapability(status, "mayStillAct")))) return <Verdict receipt={visible} />

  return <RunPrompt key={runId} scope={{ ...owner, runId }} status={status} tool={projection?.runningExternalToolCallId}
    receipt={visible} record={record} pending={pending} />
}

function Verdict({ receipt }: { receipt: CustodyVerdict | null }) {
  const { t } = useCodevalancheStudioLocalization()
  if (!receipt) return null
  return <div role="status" className={`${column} relative z-20 flex items-center gap-2 py-2 text-platform-body text-[var(--cv-fg-secondary)]`}>
    <KeyRound aria-hidden className="size-[var(--cv-icon)]" />
    {receipt.status === "allowed" ? t("studio.custody.allowed") : t("studio.custody.declined")}
  </div>
}

function belongsTo(card: CustodyCard, scope: CustodyScope) {
  return card.tenantId === scope.tenantId && card.userId === scope.userId &&
    card.workspaceId === scope.workspaceId && card.conversationId === scope.conversationId && card.runId === scope.runId &&
    (card.status === "waiting" || card.status === "allowed" || card.status === "declined") &&
    [card.requestId, card.agent, card.purpose, card.url].every(text => typeof text === "string" && text.trim()) &&
    card.url.startsWith("https://")
}

const refreshMs = 3000

function RunPrompt({ scope, status, tool, receipt, record, pending }: {
  scope: CustodyScope; status?: string; tool?: string | null
  receipt: CustodyVerdict | null; record: (receipt: CustodyVerdict) => void
  pending: RefObject<RequestIdentity | null>
}) {
  const [card, setCard] = useState<CustodyCard | null>(null)
  const pinned = useRef<CustodyCard | null>(null)
  const resolved = useRef(receipt?.requestId)
  const { tenantId, userId, workspaceId, conversationId, runId } = scope
  const finish = useCallback((requestId: string, choice: CustodyChoice) => {
    if (pending.current?.runId !== runId || pending.current.requestId !== requestId) return
    pending.current = null
    resolved.current = requestId
    pinned.current = null
    setCard(null)
    record({ runId, requestId, status: choice })
  }, [pending, record, runId])
  useLayoutEffect(() => {
    const owner = { tenantId, userId, workspaceId, conversationId, runId }
    let timer: number | undefined
    let generation = 0
    function suspend() {
      generation++
      window.clearTimeout(timer)
    }
    async function read() {
      suspend()
      if (document.hidden) { setCard(null); return }
      const ticket = generation
      try {
        const next = await readCustody(owner)
        if (generation !== ticket) return
        if (!next) { setCard(null); return }
        if (!belongsTo(next, owner)) { pending.current = null; setCard(null); return }
        if (next.requestId === resolved.current) return
        const previous = pinned.current
        if (previous?.requestId === next.requestId) {
          if (previous.agent !== next.agent || previous.purpose !== next.purpose || previous.url !== next.url) {
            pending.current = null
            setCard(null)
            return
          }
          if (previous.status === next.status && pending.current) { setCard(previous); return }
        }
        const { requestId, status, agent, purpose, url } = next
        pending.current = { runId, requestId }
        if (status !== "waiting") { finish(requestId, status); return }
        pinned.current = { ...owner, requestId, status, agent, purpose, url }
        setCard(pinned.current)
      } catch {
        if (generation === ticket) setCard(null)
      } finally {
        if (generation === ticket) timer = window.setTimeout(read, refreshMs)
      }
    }
    function hide() { suspend(); setCard(null) }
    void read()
    window.addEventListener("pagehide", hide)
    window.addEventListener("pageshow", read)
    document.addEventListener("visibilitychange", read)
    return () => {
      suspend()
      window.removeEventListener("pagehide", hide)
      window.removeEventListener("pageshow", read)
      document.removeEventListener("visibilitychange", read)
    }
  }, [tenantId, userId, workspaceId, conversationId, runId, status, tool, finish, pending])

  if (!card) return <Verdict receipt={receipt} />
  return <PrivateRequest key={card.requestId} card={card} done={choice => {
    if (pinned.current?.requestId !== card.requestId) return
    finish(card.requestId, choice)
  }} />
}

function PrivateRequest({ card, done }: { card: CustodyCard; done: (status: "allowed" | "declined") => void }) {
  const { t } = useCodevalancheStudioLocalization()
  const id = useId()
  const host = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<"idle" | "pending" | "failed">("idle")
  const [format, setFormat] = useState<"empty" | "invalid" | "valid">("empty")
  const pending = state === "pending"

  useLayoutEffect(() => {
    // Keep the native field outside React's value tracker and outside every form.
    const field = document.createElement("input")
    field.type = "password"
    field.id = id
    field.autocomplete = "off"
    field.autocapitalize = "none"
    field.spellcheck = false
    field.required = true
    field.setAttribute("aria-describedby", id + "-details")
    field.className = "block h-[var(--cv-control-lg)] w-full min-w-0 bg-transparent px-3 text-platform-body outline-none"
    const isolate = (event: Event) => event.stopPropagation()
    for (const type of ["keydown", "keyup", "keypress", "paste", "beforeinput", "input", "change",
      "compositionstart", "compositionupdate", "compositionend", "textInput"]) field.addEventListener(type, isolate)
    for (const type of ["copy", "cut", "dragstart", "drop"]) field.addEventListener(type, event => {
      event.preventDefault()
      event.stopPropagation()
    })
    field.addEventListener("input", () => {
      setState(previous => previous === "failed" ? "idle" : previous)
      setFormat(!field.value ? "empty" : validCustodySecret(field.value) ? "valid" : "invalid")
    })
    const clear = () => { field.value = ""; setFormat("empty") }
    const hide = () => { if (document.hidden) clear() }
    document.addEventListener("visibilitychange", hide)
    window.addEventListener("pagehide", clear)
    host.current?.append(field)
    return () => {
      document.removeEventListener("visibilitychange", hide)
      window.removeEventListener("pagehide", clear)
      field.value = ""
      field.remove()
    }
  }, [id])

  useLayoutEffect(() => {
    const field = host.current?.querySelector("input")
    if (!field) return
    field.setAttribute("aria-invalid", String(format === "invalid"))
    field.setAttribute("aria-describedby", id + "-details" + (format === "invalid" ? " " + id + "-format" : ""))
  }, [format, id])

  function answer(event: MouseEvent<HTMLButtonElement>, allow: boolean) {
    const field = host.current?.querySelector("input")
    if (!event.isTrusted || !field?.isConnected || field.disabled || document.hidden || (allow && !field.value)) return
    field.disabled = true
    setState("pending")
    function failed() {
      if (!field?.isConnected) return
      field.disabled = false
      setState("failed")
      field.focus()
    }
    try {
      void answerCustody(card, allow ? field.value : null).then(accepted => {
        if (accepted) done(allow ? "allowed" : "declined")
        else failed()
      }, failed)
    } catch {
      failed()
    } finally {
      field.value = ""
      setFormat("empty")
    }
  }

  return <section aria-labelledby={id + "-label"} aria-busy={pending}
    onKeyDown={event => event.stopPropagation()} onKeyUp={event => event.stopPropagation()}
    className={`${column} relative z-20 my-2 max-h-[var(--cv-size-custody-max-h)] shrink-0 overflow-y-auto rounded-[var(--cv-chat-radius)] border border-[var(--cv-accent)] bg-[var(--cv-surface-raised)] p-3 text-platform-body text-[var(--cv-fg)]`}>
    <div className="flex items-center gap-2 font-semibold">
      <KeyRound aria-hidden className="size-[var(--cv-icon)] shrink-0" />
      <label id={id + "-label"} htmlFor={id}>{t("studio.custody.label")}</label>
      <span className="ms-auto rounded-cv-pill bg-[var(--cv-accent)] px-2 text-platform-caption text-[var(--cv-accent-contrast)]">{t("studio.custody.private")}</span>
    </div>
    <div id={id + "-details"} className="mt-2 text-platform-caption text-[var(--cv-fg-secondary)] [overflow-wrap:anywhere]">
      <dl className="grid grid-cols-[var(--cv-size-custody-columns)] gap-x-3 gap-y-1">
        <dt>{t("studio.custody.requestedBy")}</dt><dd><bdi className="font-semibold">{card.agent}</bdi></dd>
        <dt>{t("studio.custody.purpose")}</dt><dd><bdi>{card.purpose}</bdi></dd>
        <dt>{t("studio.custody.destination")}</dt><dd className="min-w-0"><bdi dir="ltr" className="font-mono font-semibold text-[var(--cv-fg)]">{card.url}</bdi></dd>
      </dl>
      <p className="mt-2">{t("studio.custody.once")}</p>
    </div>
    <div ref={host} className="mt-2 rounded-[var(--cv-radius-surface)] border border-[var(--cv-border-strong)] focus-within:ring-2 focus-within:ring-[var(--cv-accent)]" />
    {format === "invalid" && <p id={id + "-format"} role="alert" className="mt-2 text-platform-caption text-[var(--cv-danger)]">{t("studio.custody.format")}</p>}
    {state === "failed" && <p role="alert" className="mt-2 text-platform-caption text-[var(--cv-danger)]">{t("studio.custody.failure")}</p>}
    <div className="mt-3 flex flex-wrap gap-2">
      <Button type="button" size="sm" disabled={pending || format !== "valid"} onClick={event => answer(event, true)}>{t("studio.custody.allow")}</Button>
      <Button type="button" size="sm" variant="outline" disabled={pending} onClick={event => answer(event, false)}>{t("studio.custody.decline")}</Button>
    </div>
  </section>
}
