"use client"

import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type FormEvent, type KeyboardEvent } from "react"

import { Button } from "@/components/ui/button"
import { DECISION_SURFACE_ACTIONS_CLASS, DECISION_SURFACE_BODY_CLASS, DecisionButton, DecisionSurface } from "@/components/ui/decision-surface"
import { ChoiceList, ChoiceListItem } from "@/components/ui/choice-list"
import { Input } from "@/components/ui/input"
import { BusyIndicator } from "@/components/ui/screen-states"
import { Textarea } from "@/components/ui/textarea"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { ArrowLeft, ArrowUp, ChevronDown, Monitor, Square, Settings } from "@/components/ui/icons"
import { StatusPill } from "@/components/ui/status"
import {
  codevalancheRemotePcTone,
  readCodevalancheRemotePcLoad,
  readCodevalancheRemotePcsClient,
  type CodevalancheRemotePcAnswers,
  type CodevalancheRemotePcConversation,
  type CodevalancheRemotePcApprovalAnswer,
  type CodevalancheRemotePcQuestion,
  type CodevalancheRemotePcRow,
} from "@/lib/desktop/codevalancheRemotePcs"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { localizeCodevalancheRunStatusBody } from "@/lib/localization/codevalancheRunStatusCopy"
import { isCodevalancheCloseToLimitMessage } from "./containers/codevalancheStudioConversationProjection"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheTranslator } from "@/lib/localization/codevalancheLocaleMessages"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { CodevalancheRemotePcLoadChip, describeCodevalancheRemotePcState } from "@/app/studio/settings/_components/CodevalancheRemotePcList"
import { CodevalancheRecommendedOptionLabel } from "./CodevalancheRecommendedOptionLabel"
import { CodevalancheStudioChatMessageView, CodevalancheStudioTranscriptSurface } from "./CodevalancheStudioChatMessageView"
import { CodevalancheStudioConversationHeaderView } from "./CodevalancheStudioConversationHeaderView"
import { CodevalancheStudioRemotePcNotice } from "./CodevalancheStudioRemotePcNotice"
import { CodevalancheStudioConversationRowView } from "./CodevalancheStudioConversationRowView"
import { CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS } from "./codevalancheStudioChatPanelShared"
import { readCodevalancheUserQuestionPrompt } from "./codevalancheUserQuestionPrompt"
import {
  openCodevalancheStudioRemoteConversation,
  readCodevalancheStudioRemotePcCatalog,
  selectCodevalancheStudioRemotePc,
  storeCodevalancheStudioRemotePcCatalog,
  subscribeCodevalancheStudioRemotePcSelection,
  type CodevalancheStudioRemotePcCatalog,
} from "./codevalancheStudioRemotePcSelection"
import {
  answerCodevalancheStudioRemoteApproval,
  answerCodevalancheStudioRemoteQuestion,
  clearCodevalancheStudioRemoteRunNote,
  discardCodevalancheStudioRemoteMessage,
  readCodevalancheStudioRemoteRun,
  resendCodevalancheStudioRemoteMessage,
  resumeCodevalancheStudioRemoteRuns,
  sendCodevalancheStudioRemoteMessage,
  stopCodevalancheStudioRemoteRun,
  subscribeCodevalancheStudioRemoteRuns,
  type CodevalancheStudioRemoteRun,
  type CodevalancheStudioRemoteRunDeps,
} from "./codevalancheStudioRemotePcRuns"

/**
 * Several PCs in the Studio (part 4, 18 Dec 2026): the "This PC ▾" picker at
 * the top of the sidebar, the other PC's conversation list in its place, and
 * the other PC's conversation over the chat. All three draw nothing unless the
 * `remotePcs` switch is on and another PC is paired.
 *
 * Part 5: the conversation takes a message (composer), Stop, and answers to
 * the run's approval or question, all through the shell; a Send whose fate is
 * unknown stays as one quiet line with Send again / Discard.
 */

const CATALOG_POLL_MS = 15_000

function useRemoteCatalog(pcId: string | null): CodevalancheStudioRemotePcCatalog | null {
  return useSyncExternalStore(
    subscribeCodevalancheStudioRemotePcSelection,
    () => readCodevalancheStudioRemotePcCatalog(pcId),
    () => null,
  )
}

/** The pure picker: Vitrina and tests draw it with sample rows. */
export function CodevalancheStudioRemotePcPickerView(input: {
  pcs: readonly CodevalancheRemotePcRow[]
  selectedId: string | null
  now: number
  onSelect: (pcId: string | null) => void
  onManage?: (() => void) | null
}) {
  const selected = input.selectedId ? input.pcs.find((pc) => pc.id === input.selectedId) ?? null : null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="codevalanche-remote-pc-picker"
          aria-label={settingsT("settings.remotePcs.pickerLabel")}
          className="h-8 max-w-full justify-start gap-1.5 px-2 text-platform-label font-semibold text-[var(--cv-fg-secondary)]"
        >
          <Monitor aria-hidden className="shrink-0" />
          <span className="min-w-0 truncate">{selected ? selected.name : settingsT("settings.remotePcs.thisPc")}</span>
          <ChevronDown aria-hidden className="shrink-0 text-[var(--cv-fg-muted)]" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-64 max-w-80">
        <DropdownMenuLabel>{settingsT("settings.remotePcs.pickerLabel")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={input.selectedId ?? ""} onValueChange={(value) => input.onSelect(value || null)}>
          <DropdownMenuRadioItem value="" data-testid="codevalanche-remote-pc-option">
            <span className="min-w-0 truncate">{settingsT("settings.remotePcs.thisPc")}</span>
          </DropdownMenuRadioItem>
          {input.pcs.map((pc) => {
            const load = readCodevalancheRemotePcLoad(pc)
            return (
              <DropdownMenuRadioItem key={pc.id} value={pc.id} data-testid="codevalanche-remote-pc-option" data-state={pc.state}>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="min-w-0 truncate">{pc.name}</span>
                  <span className="flex flex-wrap items-center gap-1.5">
                    <StatusPill tone={codevalancheRemotePcTone(pc.state)} dot className="max-w-full">
                      <span className="truncate">{describeCodevalancheRemotePcState(pc)}</span>
                    </StatusPill>
                    {load && pc.state === "connected" ? <CodevalancheRemotePcLoadChip load={load} now={input.now} compact /> : null}
                  </span>
                </span>
              </DropdownMenuRadioItem>
            )
          })}
        </DropdownMenuRadioGroup>
        {input.onManage ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={input.onManage}><Settings className="size-[var(--cv-icon)]" />{settingsT("settings.remotePcs.manage")}</DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The picker at the top of the sidebar; nothing unless another PC is paired. */
export function CodevalancheStudioRemotePcPicker({ pcs, selectedId, onManage }: {
  pcs: readonly CodevalancheRemotePcRow[]
  selectedId: string | null
  onManage: () => void
}) {
  return (
    <div className="px-2 pb-1" data-testid="codevalanche-remote-pc-picker-slot">
      <CodevalancheStudioRemotePcPickerView pcs={pcs} selectedId={selectedId} now={Date.now()} onSelect={selectCodevalancheStudioRemotePc} onManage={onManage} />
      {pcs.map(pc => pc.state === "connected" || pc.state === "offline" || pc.state === "reconnecting"
        ? <CodevalancheStudioRemotePcNotice key={pc.id} pc={pc} selectedId={selectedId} />
        : null)}
    </div>
  )
}

/**
 * The other PC writes its run-status sentences (a run that ended without an
 * answer, ...) as stable English bytes, as it stores them; this PC reads them
 * in its own language, the same way the local transcript does.
 */
function readRemoteBody(message: { role: string; body: string }, translator: CodevalancheTranslator): string {
  return message.role === "assistant" ? localizeCodevalancheRunStatusBody(message.body, translator) : message.body
}

/**
 * The card's line: the agent's last reply in this conversation, as plain text.
 * The reply is markdown, so a heading's "#", a quote's ">" and a list's
 * marker at the start of a line are left out, as a recap would.
 */
function codevalancheStudioRemoteLastReply(messages: readonly { role: string; body: string }[], translator: CodevalancheTranslator): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message.role !== "assistant" || !message.body.trim()) continue
    const text = readRemoteBody(message, translator).replace(/^[ \t]{0,3}(?:#{1,6}|>|[-*+])[ \t]+/gmu, "").trim().replace(/\s+/gu, " ")
    if (text) return text.slice(0, 240)
  }
  return null
}

/** The pure list of the other PC's conversations. */
export function CodevalancheStudioRemotePcConversationListView(input: {
  pc: CodevalancheRemotePcRow
  catalog: CodevalancheStudioRemotePcCatalog | null
  selectedConversationId: string | null
  onOpen: (conversationId: string) => void
  onBack: () => void
}) {
  const { catalog, pc } = input
  const { translator } = useCodevalancheStudioLocalization()
  const note = (text: string) => <p className="px-2.5 py-1 text-platform-caption text-[var(--cv-fg-muted)]">{text}</p>
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="codevalanche-remote-pc-conversations">
      <div className="flex items-center gap-1 px-2 py-1">
        <Button type="button" variant="ghost" size="icon-xs" aria-label={settingsT("settings.remotePcs.backToThisPc")} onClick={input.onBack}>
          <ArrowLeft aria-hidden className="rtl:rotate-180" />
        </Button>
        <h2 className="min-w-0 truncate text-platform-label font-semibold text-[var(--cv-fg-muted)]">{settingsT("settings.remotePcs.conversations")}</h2>
      </div>
      {pc.state !== "connected" ? note(describeCodevalancheRemotePcState(pc)) : null}
      <nav aria-label={settingsT("settings.remotePcs.conversationsOn", { name: pc.name })} className="cv-sb min-h-0 flex-1 overflow-y-auto">
        {catalog?.status === "ready" ? (
          // The same card column as this PC's own list: no inset of its own, so
          // a card is as wide as a local one and its title is not cut short.
          catalog.conversations.length > 0 ? <div className="cv-sb-cards cv-sb-cards--compact">{catalog.conversations.map((conversation) => {
            const recap = codevalancheStudioRemoteLastReply(conversation.messages, translator)
            return <CodevalancheStudioConversationRowView
              key={conversation.id}
              // Read-only: no Pin or ⋯ to make room for, so the time stays on hover.
              data-readonly-card=""
              presentation={{
                conversation: {
                  id: conversation.id,
                  title: conversation.title,
                  ...(conversation.updatedAt ? { updatedAt: conversation.updatedAt } : {}),
                  // The same 2-line recap a local card shows: the agent's last reply.
                  ...(recap ? { lastReplyRecap: recap } : {}),
                },
                href: "#",
                tabIndex: 0,
                isActive: conversation.id === input.selectedConversationId,
                onClick: (event) => { event.preventDefault(); input.onOpen(conversation.id) },
              }}
            />
          })}</div> : note(settingsT("settings.remotePcs.noConversations", { name: pc.name }))
        ) : catalog?.status === "unavailable" ? note(settingsT("settings.remotePcs.error.readFailed"))
          : pc.state === "connected" ? <p role="status" className="px-2.5 py-1 text-platform-caption text-[var(--cv-fg-muted)]">{settingsT("settings.remotePcs.reading")}</p> : null}
      </nav>
    </div>
  )
}

/**
 * The sidebar's list while another PC is chosen. Reads that PC's catalog on
 * choosing it and every 15 s while the window is visible and it is connected.
 */
/** Read the other PC's conversations now and keep them (memory only). */
export async function refreshCodevalancheStudioRemotePcCatalog(pcId: string): Promise<boolean> {
  const client = readCodevalancheRemotePcsClient()
  if (!client) return false
  const answer = await client.readConversations(pcId)
  storeCodevalancheStudioRemotePcCatalog(pcId, answer.ok
    ? { status: "ready", workspaces: answer.workspaces, conversations: answer.conversations.map(conversation => ({
      ...conversation, messages: conversation.messages.filter(message => !isCodevalancheCloseToLimitMessage(message)),
    })) }
    : { status: "unavailable" })
  if (answer.ok) void resumeCodevalancheStudioRemoteRuns({ client, refreshCatalog: refreshCodevalancheStudioRemotePcCatalog }, pcId)
  return answer.ok
}

export function CodevalancheStudioRemotePcConversationList({ pc, conversationId }: { pc: CodevalancheRemotePcRow; conversationId: string | null }) {
  const catalog = useRemoteCatalog(pc.id)
  const connected = pc.state === "connected"
  useEffect(() => {
    if (!connected) return
    const pcId = pc.id
    if (!readCodevalancheStudioRemotePcCatalog(pcId)) storeCodevalancheStudioRemotePcCatalog(pcId, { status: "loading" })
    return startVisibleCompletionScheduledBrowserPoll(async () => { await refreshCodevalancheStudioRemotePcCatalog(pcId) }, CATALOG_POLL_MS)
  }, [pc.id, connected])
  return (
    <CodevalancheStudioRemotePcConversationListView
      pc={pc}
      catalog={catalog}
      selectedConversationId={conversationId}
      onOpen={openCodevalancheStudioRemoteConversation}
      onBack={() => selectCodevalancheStudioRemotePc(null)}
    />
  )
}


/**
 * The transcript while a message of ours is live: the other PC's own copy of
 * it (and what follows) is left out, so the live part is not drawn twice.
 */
function codevalancheStudioRemoteTranscript(messages: CodevalancheRemotePcConversation["messages"], prompt: string | null): CodevalancheRemotePcConversation["messages"] {
  if (!prompt) return messages
  for (let index = messages.length - 1; index >= Math.max(0, messages.length - 4); index -= 1) {
    if (messages[index].role === "user" && messages[index].body.trim() === prompt.trim()) return messages.slice(0, index)
  }
  return messages
}

export const CODEVALANCHE_REMOTE_PC_PLACED_KEYS = {
  leastBusy: "settings.remotePcs.placed.leastBusy",
  chosen: "settings.remotePcs.placed.chosen",
  thisPcLeastBusy: "settings.remotePcs.placed.thisPcLeastBusy",
  thisPcWithinTie: "settings.remotePcs.placed.thisPcWithinTie",
  othersBusyOrOffline: "settings.remotePcs.placed.othersBusyOrOffline",
  noOtherPc: "settings.remotePcs.placed.noOtherPc",
  keptHere: "settings.remotePcs.placed.keptHere",
} as const

const NOTE_KEYS = {
  notSent: "settings.remotePcs.note.notSent",
  refused: "settings.remotePcs.note.refused",
  conversationGone: "settings.remotePcs.note.conversationGone",
  failed: "settings.remotePcs.note.failed",
  stopped: "settings.remotePcs.note.stopped",
  unreachable: "settings.remotePcs.error.unreachable",
  stopUnsure: "settings.remotePcs.unconfirmedStop",
  unsure: "settings.remotePcs.pendingSend",
} as const

/** The run's question: one choice list per question, a free answer when it allows one. */
function RemoteQuestionCard({ pcName, question, answering, onAnswer }: {
  pcName: string
  question: CodevalancheRemotePcQuestion
  answering: boolean
  onAnswer: (answers: CodevalancheRemotePcAnswers) => void
}) {
  const [chosen, setChosen] = useState<Record<string, readonly string[]>>({})
  const [free, setFree] = useState<Record<string, string>>({})
  const answers: Record<string, { selectedOptionIds?: readonly string[]; freeText?: string }> = {}
  for (const item of question.questions) {
    const ids = chosen[item.id] ?? []
    const text = (free[item.id] ?? "").trim()
    if (ids.length || text) answers[item.id] = { ...(ids.length ? { selectedOptionIds: ids } : {}), ...(text ? { freeText: text } : {}) }
  }
  const complete = question.questions.every((item) => answers[item.id])
  const toggle = (questionId: string, optionId: string, multi: boolean) => setChosen((current) => {
    const ids = current[questionId] ?? []
    const next = multi ? (ids.includes(optionId) ? ids.filter((id) => id !== optionId) : [...ids, optionId]) : [optionId]
    return { ...current, [questionId]: next }
  })
  return (
    <DecisionSurface tone="waiting" stacked>
      <p className="text-platform-label font-semibold text-[var(--cv-fg)]">{settingsT("settings.remotePcs.question.title", { name: pcName })}</p>
      {question.questions.map((item) => (
        <div key={item.id} className="flex min-w-0 flex-col gap-1.5">
          {item.header ? <p className="text-platform-caption text-[var(--cv-fg-muted)]">{item.header}</p> : null}
          <p className="whitespace-pre-wrap text-platform-body text-[var(--cv-fg)]">{readCodevalancheUserQuestionPrompt(item)}</p>
          {item.options.length > 0 ? (
            <ChoiceList label={readCodevalancheUserQuestionPrompt(item)}>
              {item.options.map((option) => (
                <ChoiceListItem
                  key={option.id}
                  label={<CodevalancheRecommendedOptionLabel label={option.label} />}
                  description={option.description}
                  selected={(chosen[item.id] ?? []).includes(option.id)}
                  onSelect={() => toggle(item.id, option.id, item.multiSelect)}
                />
              ))}
            </ChoiceList>
          ) : null}
          {item.allowOther || item.options.length === 0 ? (
            <Input
              value={free[item.id] ?? ""}
              onChange={(event) => setFree((current) => ({ ...current, [item.id]: event.target.value }))}
              placeholder={settingsT("settings.remotePcs.question.other")}
              aria-label={settingsT("settings.remotePcs.question.other")}
            />
          ) : null}
        </div>
      ))}
      {complete ? (
        <div className="flex justify-end">
          {answering ? <BusyIndicator decorative size="sm" /> : <DecisionButton onClick={() => onAnswer(answers)}>{settingsT("settings.remotePcs.question.answer")}</DecisionButton>}
        </div>
      ) : null}
    </DecisionSurface>
  )
}

type CodevalancheStudioRemoteConversationActions = {
  onDraftChange: (text: string) => void
  onSend: () => void
  onStop: () => void
  onResend: () => void
  onDiscard: () => void
  onApproval: (approvalId: string, decision: CodevalancheRemotePcApprovalAnswer) => void
  onAnswer: (requestId: string, answers: CodevalancheRemotePcAnswers) => void
}

/** The pure conversation: header, transcript, the live run, its cards and the composer. */
export function CodevalancheStudioRemoteConversationView(input: {
  pc: CodevalancheRemotePcRow
  title: string
  messages: CodevalancheRemotePcConversation["messages"]
  run: CodevalancheStudioRemoteRun
  draft: string
  actions: CodevalancheStudioRemoteConversationActions
}) {
  const { pc, run, actions } = input
  const { translator } = useCodevalancheStudioLocalization()
  const name = pc.name
  const live = run.runId !== null
  // Held as drawn, so a click answers the request on the screen and not one that arrived since.
  const { approval, question } = run
  const transcript = codevalancheStudioRemoteTranscript(input.messages, run.prompt)
  const canWrite = pc.state === "connected"
  // Like the local chat, the conversation opens at its newest message and
  // follows what is written while the reader is at the end; a reader who
  // scrolled up is left where they are. It opened at the top before, so the
  // newest reply (the one on the card) was below the fold.
  const scroller = useRef<HTMLDivElement | null>(null)
  const following = useRef(true)
  const tail = transcript.at(-1)
  useLayoutEffect(() => {
    const element = scroller.current
    if (following.current && element) element.scrollTop = element.scrollHeight
  }, [transcript.length, tail?.id, tail?.body, run.prompt, run.answer, live])
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (input.draft.trim() && !run.sending && !live && !run.pending) actions.onSend()
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) submit(event)
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="codevalanche-remote-conversation">
      <CodevalancheStudioConversationHeaderView
        title={input.title}
        controls={<span className="truncate text-platform-caption text-[var(--cv-fg-muted)]">{settingsT("settings.remotePcs.onPc", { name })}</span>}
      />
      <CodevalancheStudioTranscriptSurface scrollRef={scroller} onScroll={(event) => {
        const element = event.currentTarget
        following.current = element.scrollHeight - element.scrollTop - element.clientHeight < 24
      }}>
        {transcript.map((message, index) => (
          <CodevalancheStudioChatMessageView key={`${message.id}:${index}`} messageId={message.id} role={message.role} literalText={readRemoteBody(message, translator)} />
        ))}
        {run.prompt ? <CodevalancheStudioChatMessageView messageId="remote-live-prompt" role="user" literalText={run.prompt} /> : null}
        {live && run.answer ? <CodevalancheStudioChatMessageView messageId="remote-live-answer" role="assistant" literalText={run.answer} streaming /> : null}
      </CodevalancheStudioTranscriptSurface>
      {/* The same centred column as the transcript and the local composer, so the
          answer and the box under it line up as in this PC's own chat. */}
      <div className={`${CODEVALANCHE_STUDIO_CHAT_CONTENT_COLUMN_CLASS} flex shrink-0 flex-col gap-2 pb-3 pt-2`} data-testid="codevalanche-remote-composer-area">
        {live && run.placed ? (
          <p className="text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-remote-placed">
            {settingsT(CODEVALANCHE_REMOTE_PC_PLACED_KEYS[run.placed], { name })}
          </p>
        ) : null}
        {live && !run.answer && !run.approval && !run.question ? (
          <BusyIndicator showLabel size="sm" label={settingsT("settings.remotePcs.working", { name })} className="flex text-platform-caption text-[var(--cv-fg-muted)]" />
        ) : null}
        {live && approval ? (
          <DecisionSurface tone="waiting">
            <div className={DECISION_SURFACE_BODY_CLASS}>
              <p className="text-platform-label font-semibold text-[var(--cv-fg)]">{settingsT("settings.remotePcs.approval.title", { name })}</p>
              {approval.title ? <p className="text-platform-body text-[var(--cv-fg)]">{approval.title}</p> : null}
              {approval.command ? <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-[var(--cv-radius-control)] bg-[var(--cv-surface-raised)] px-2 py-1 font-mono text-platform-caption text-[var(--cv-fg)]">{approval.command}</pre> : null}
            </div>
            <div className={`${DECISION_SURFACE_ACTIONS_CLASS} flex flex-wrap items-center justify-end gap-2`} data-testid="codevalanche-remote-approval-actions">
              {run.answering ? <BusyIndicator decorative size="sm" /> : (
                <>
                  <DecisionButton variant="outline" onClick={() => actions.onApproval(approval.approvalId, "deny")}>{settingsT("settings.remotePcs.approval.deny")}</DecisionButton>
                  {approval.allowAlways ? <DecisionButton variant="outline" onClick={() => actions.onApproval(approval.approvalId, "allowAlways")}>{settingsT("settings.remotePcs.approval.allowAlways")}</DecisionButton> : null}
                  <DecisionButton onClick={() => actions.onApproval(approval.approvalId, "allowOnce")}>{settingsT("settings.remotePcs.approval.allowOnce")}</DecisionButton>
                </>
              )}
            </div>
          </DecisionSurface>
        ) : null}
        {live && question ? <RemoteQuestionCard key={question.requestId} pcName={name} question={question} answering={run.answering} onAnswer={answers => actions.onAnswer(question.requestId, answers)} /> : null}
        {run.pending ? (
          <DecisionSurface tone="warning" align="center">
            <p className={`${DECISION_SURFACE_BODY_CLASS} text-platform-body text-[var(--cv-fg)]`} data-testid="codevalanche-remote-pending">{settingsT("settings.remotePcs.pendingSend", { name })}</p>
            <div className={`${DECISION_SURFACE_ACTIONS_CLASS} flex items-center justify-end gap-2`}>
              {run.sending ? <BusyIndicator decorative size="sm" /> : (
                <>
                  <DecisionButton variant="outline" onClick={actions.onDiscard}>{settingsT("settings.remotePcs.discard")}</DecisionButton>
                  <DecisionButton onClick={actions.onResend}>{settingsT("settings.remotePcs.resend")}</DecisionButton>
                </>
              )}
            </div>
          </DecisionSurface>
        ) : null}
        {run.note ? <p role="status" className="text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-remote-note">{settingsT(NOTE_KEYS[run.note], { name })}</p> : null}
        {canWrite ? (
          <form onSubmit={submit} className="flex items-end gap-2 rounded-[var(--cv-radius-surface)] border border-[var(--cv-border-subtle)] bg-[var(--cv-surface)] p-2" data-testid="codevalanche-remote-composer">
            <Textarea
              variant="bare"
              rows={1}
              value={input.draft}
              onChange={(event) => actions.onDraftChange(event.target.value)}
              onKeyDown={onKeyDown}
              placeholder={settingsT("settings.remotePcs.composerPlaceholder", { name })}
              aria-label={settingsT("settings.remotePcs.composerPlaceholder", { name })}
              className="max-h-48 min-h-8 flex-1 px-1 py-1 text-platform-body"
            />
            {live ? (
              run.answering ? <BusyIndicator decorative size="sm" /> : (
                <Button type="button" size="icon-composer" variant="default" aria-label={settingsT("settings.remotePcs.stop")} onClick={actions.onStop} data-testid="codevalanche-remote-stop">
                  <Square aria-hidden />
                </Button>
              )
            ) : run.sending && !run.pending ? <BusyIndicator decorative size="sm" /> : input.draft.trim() && !run.pending ? (
              <Button type="submit" size="icon-composer" variant="default" aria-label={settingsT("settings.remotePcs.send")} data-testid="codevalanche-remote-send">
                <ArrowUp aria-hidden />
              </Button>
            ) : null}
          </form>
        ) : (
          <p className="text-center text-platform-caption text-[var(--cv-fg-muted)]" data-testid="codevalanche-remote-waits">
            {settingsT("settings.remotePcs.waitsForConnection", { name })}
          </p>
        )}
      </div>
    </div>
  )
}

const drafts = new Map<string, string>()

/** Over the chat while one of another PC's conversations is open. */
export function CodevalancheStudioRemoteConversationCover({ pc, conversation }: {
  pc: CodevalancheRemotePcRow
  conversation: CodevalancheRemotePcConversation
}) {
  const pcId = pc.id
  const conversationId = conversation.id
  const run = useSyncExternalStore(
    subscribeCodevalancheStudioRemoteRuns,
    () => readCodevalancheStudioRemoteRun(pcId, conversationId),
    () => readCodevalancheStudioRemoteRun(null, null),
  )
  const draftKey = `${pcId}/${conversationId}`
  const [, refreshDraft] = useState(0)
  const draft = drafts.get(draftKey) ?? ""
  const client = readCodevalancheRemotePcsClient()
  const setDraft = (text: string) => {
    drafts.set(draftKey, text)
    refreshDraft((revision) => revision + 1)
  }
  const restoreDraft = (text: string | null) => {
    if (!text) return
    const newer = drafts.get(draftKey)
    setDraft(newer ? text + "\n" + newer : text)
  }
  const deps = (): CodevalancheStudioRemoteRunDeps | null => client ? { client, refreshCatalog: refreshCodevalancheStudioRemotePcCatalog } : null
  const actions: CodevalancheStudioRemoteConversationActions = {
    onDraftChange: (text) => { setDraft(text); clearCodevalancheStudioRemoteRunNote(pc.id, conversationId) },
    onSend: () => {
      const ready = deps()
      const text = draft.trim()
      if (!ready || !text) return
      void sendCodevalancheStudioRemoteMessage(ready, pc.id, conversationId, text).then((left) => { if (left && drafts.get(draftKey) === draft) setDraft("") })
    },
    onStop: () => { const ready = deps(); if (ready) void stopCodevalancheStudioRemoteRun(ready, pc.id, conversationId) },
    onResend: () => { const ready = deps(); if (ready) void resendCodevalancheStudioRemoteMessage(ready, pc.id, conversationId).then(restoreDraft) },
    onDiscard: () => {
      const ready = deps()
      if (ready) void discardCodevalancheStudioRemoteMessage(ready, pc.id, conversationId).then(restoreDraft)
    },
    onApproval: (approvalId, decision) => { const ready = deps(); if (ready) void answerCodevalancheStudioRemoteApproval(ready, pc.id, conversationId, approvalId, decision) },
    onAnswer: (requestId, answers) => { const ready = deps(); if (ready) void answerCodevalancheStudioRemoteQuestion(ready, pc.id, conversationId, requestId, answers) },
  }
  return (
    <div className="absolute inset-0 z-30 flex min-h-0 flex-col bg-[var(--codevalanche-studio-panel-bg)]">
      <CodevalancheStudioRemoteConversationView key={conversationId} pc={pc} title={conversation.title} messages={conversation.messages} run={run} draft={draft} actions={actions} />
    </div>
  )
}
