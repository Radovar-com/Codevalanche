"use client"

import { StudioCreativeDock } from "./studioCreativeDock"
import { ArcadeChatBinding, setArcadeSlot } from "./CodevalancheArcadeSlot"
import { useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react"
import type { ArcadeAdmission, ArcadeHostContract, ArcadeNativeGameRequest } from "@/lib/contracts/arcade/hostContract.ts"
import type { CodevalancheStudioChatPanelProps } from "@/app/studio/_components/codevalancheStudioChatPanelProps"
import { useAgentChatBlockingSlot } from "@/app/studio/_components/containers/agentChatBlockingSlot.tsx"
import { mapCompanionRunStatus } from "@/lib/companion/companionPetMood.ts"
import { isDraftWorkspaceConversationId } from "@/lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { readCodevalancheAgentRunStatusCapabilities, readCodevalancheAgentStudioDisplayStatus,
  resolveCodevalancheLiveStepsRunId } from "@/lib/agent/codevalancheAgentRunStatusTable.ts"
import { readCodevalancheStudioAgentCopyConversation, useCodevalancheStudioAgentCopyConversation,
} from "@/app/studio/_components/codevalancheStudioAgentCopyScope.ts"

type Generate = (request: ArcadeNativeGameRequest) => Promise<ArcadeAdmission>
export type ArcadeBinding = {
  input: CodevalancheStudioChatPanelProps
  form: RefObject<HTMLFormElement | null>
  generate?: Generate
}
type Generated = { generatedLevel?: string; generatedRequestId?: string }
type AgentSource = Generated & {
  workshopDock: React.ContextType<typeof StudioCreativeDock>
  workspaceId: string
  conversationId: string
  editor: RefObject<HTMLTextAreaElement | null>
  form: ArcadeBinding["form"]
  blocking: HTMLElement | null
  action: RefObject<Generate | undefined>
  owner: object
  runId: string | null
  running: boolean
  /** The composer can take a message now. */
  ready: boolean
  liveId: string | null
  decision: string | null
  attentionId?: string
  workId?: string
  agentReason?: string
  unsuccessful: boolean
}
type AgentSignal = Generated & {
  workshopDock?: React.ContextType<typeof StudioCreativeDock>
  composerInset?: number
  agentState: "idle" | "working" | "needs_attention" | "finished"
  agentEventId?: string
  agentQuestion?: boolean
  agentReady?: boolean
  agentReason?: string
  agentConversationId?: string
  onLaunchInAgent?: (prompt: string, move?: (conversation: string) => void) => false | Promise<ArcadeAdmission>
  onFocusAgent: () => void
}

let source: AgentSource | null = null
let serial = 0
let deliveredAttention: string | undefined
const listeners = new Set<() => void>()
function publish(next: AgentSource | null) {
  source = next
  for (const listener of listeners) listener()
}
const subscribeAgentState: ArcadeHostContract["subscribeAgentState"] = listener => {
  listeners.add(listener)
  if (listeners.size === 1) setArcadeSlot(AttachedAgent)
  return () => {
    listeners.delete(listener)
    if (!listeners.size) {
      source = null
      setArcadeSlot(null)
    }
  }
}
const snapshot = () => source
const empty = () => null
const selected = (chat: AgentSource) =>
  readCodevalancheStudioAgentCopyConversation(chat.workspaceId) === chat.conversationId
const conversationKey = (chat: AgentSource) => JSON.stringify([chat.workspaceId, chat.conversationId])

function requestId(text: string) {
  const ids = text.match(/\bARCADE_BUILD_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/gi)
  return ids && new Set(ids).size === 1 ? ids[0] : undefined
}

function generated(answer: string, user: string | undefined): Generated {
  if (!answer || answer.length > 65_536) return {}
  const replyId = requestId(answer)
  const asked = user && requestId(user)
  if (answer.includes("ARCADE_BUILD_") && !replyId || asked && replyId && asked !== replyId) return {}
  const generatedRequestId = replyId || asked
  if (!generatedRequestId) return {}
  // Only strip a single JSON fence. Validation belongs to the workshop.
  // A malformed answer is returned as inert text for its repair path.
  const parts = answer.split("```")
  const block = parts.length === 3 && /^(?:arcade\.)?json[ \t]*\r?\n/i.test(parts[1])
    ? parts[1].slice(parts[1].indexOf("\n") + 1).trim() : ""
  return { generatedRequestId, generatedLevel: block || answer }
}

function approvalReason(approval: { scope: string; commandPreview?: string | null } | null | undefined) {
  if (!approval) return undefined
  const { scope } = approval
  if (scope === "terminal.exec") {
    const op = /^\s*git\s+(push|fetch|pull|commit|add|status|diff|checkout|merge|rebase)(?:\s|$)/.exec(approval.commandPreview || "")
    if (op) return "git " + op[1]
  }
  return ["fs.write", "remote.execute", "terminal.exec", "plugin.execute", "network"].includes(scope) ? scope : undefined
}

const sent = new WeakMap<AgentSource["editor"], string>()
const admitting = new WeakSet<AgentSource["editor"]>()
const generateGame: ArcadeHostContract["generateGame"] = async request => {
  const chat = source
  if (!chat || !listeners.size || !selected(chat) || conversationKey(chat) !== request.agentConversationId ||
      !chat.action.current || !request.prompt || request.prompt.length > 32768) return "refused"
  const marker = requestId(request.prompt)
  if (!marker || marker === sent.get(chat.editor)) return "refused"
  if (chat.running || chat.decision || admitting.has(chat.editor)) return "busy"
  admitting.add(chat.editor)
  let moved = false
  try {
    const result = await chat.action.current({
      isCurrent: () => source === chat && selected(chat) && !!chat.action.current,
      workspaceId: chat.workspaceId, conversationId: chat.conversationId, prompt: request.prompt,
      onConversationMaterialized: transfer => {
        if (moved || !isDraftWorkspaceConversationId(chat.conversationId) || transfer.workspaceId !== chat.workspaceId ||
            transfer.fromConversationId !== chat.conversationId || !transfer.toConversationId.trim() ||
            isDraftWorkspaceConversationId(transfer.toConversationId)) return
        moved = true
        request.onMaterialized?.(JSON.stringify([transfer.workspaceId, transfer.toConversationId]))
      },
    })
    if (result === "accepted") sent.set(chat.editor, marker)
    return result
  } catch { return "refused" }
  finally { admitting.delete(chat.editor) }
}

// Subscribe to the selected pane only while the launcher mounts the bridge.
// A live text delta never crosses the effect dependencies or notifies Arcade.
function AttachedAgent() {
  const workshopDock = useContext(StudioCreativeDock)
  const read = useContext(ArcadeChatBinding)!
  const { input, form, generate } = read()
  const { slot: blocking } = useAgentChatBlockingSlot()
  const workspaceId = input.selectedWorkspace?.id ?? ""
  const { conversationId, chatInputRef: editor, isRunningAgent: running } = input
  const active = useCodevalancheStudioAgentCopyConversation(workspaceId)
  const eligible = !!workspaceId && !!conversationId && active === conversationId && input.arcadeCurrent?.() === true
  const owner = useMemo(() => ({}), [eligible, workspaceId, conversationId])
  const projection = input.desktopAgentProjection ?? null
  const statusName = readCodevalancheAgentStudioDisplayStatus(projection)
  const status = readCodevalancheAgentRunStatusCapabilities(statusName)
  const liveId = input.admittedDesktopRunId || resolveCodevalancheLiveStepsRunId(projection)
  const runId = liveId || projection?.runId || null
  const same = liveId && projection?.runId === liveId && status?.mayStillAct ? projection : null
  const approval = same?.pendingApproval || same?.pendingRemoteApproval || same?.olderPendingApprovals?.[0]
  const question = same?.pendingUserQuestion
  const decision = approval && mapCompanionRunStatus({ status: statusName, hasPendingApproval: true }) === "waiting_approval"
    ? "run-decision:approval:" + approval.approvalId
    : question?.status === "waiting" ? "run-decision:question:" + question.requestId : null
  const unsuccessful = !!status?.outcome && status.outcome !== "succeeded" && projection?.runId === runId
  const agentReason = approvalReason(approval)
  const idle = eligible && !running && !liveId && !unsuccessful
  const serverEntries = idle ? input.conversation?.entries : undefined
  const localEntries = idle ? input.localEntries : undefined
  const finalAnswer = idle && status?.terminal && status.outcome === "succeeded" ? projection?.assistantMessage : null
  const { generatedLevel, generatedRequestId } = useMemo<Generated>(() => {
    if (!idle) return {}
    const last = serverEntries?.findLast(entry => entry.kind === "agent" || entry.kind === "user")
    const stored = last?.kind === "agent" && last.status === "success" ? last : null
    const id = runId ?? stored?.relatedId
    if (!id) return {}
    const body = finalAnswer || (stored?.relatedId === id ? stored.body : "")
    const user = localEntries?.findLast(entry => entry.role === "user" && entry.runId === id)?.body ??
      serverEntries?.findLast(entry => entry.kind === "user" && entry.relatedId === id)?.body
    return generated(body, user)
  }, [idle, serverEntries, localEntries, runId, finalAnswer])

  const action = useRef<Generate | undefined>(undefined)
  const sender = eligible && !running && !liveId && !decision ? generate : undefined
  const ready = !!sender
  useLayoutEffect(() => { action.current = sender }, [sender])
  useLayoutEffect(() => () => { if (source?.owner === owner) publish(null) }, [owner])
  useLayoutEffect(() => {
    if (!eligible || !listeners.size) return
    const attentionId = decision ? JSON.stringify([workspaceId, conversationId, runId, decision]) : undefined
    const workId = running || liveId ? (source?.owner === owner && source.runId === runId && source.workId || "work-" + ++serial) : undefined
    publish({ workshopDock, owner, workspaceId, conversationId, editor, form, blocking, action, runId, liveId, decision, attentionId,
      workId, agentReason, generatedLevel, generatedRequestId, running: running || !!liveId, ready, unsuccessful })
  }, [workshopDock, owner, eligible, workspaceId, conversationId, editor, form, blocking, runId, liveId, decision, running, ready, unsuccessful,
    agentReason, generatedLevel, generatedRequestId])
  return null
}

function focusChat(expected: AgentSource) {
  // A minimize can unmount the consumer before the launcher restores focus.
  // The actual editor and neutral decision slot still belong to Studio.
  requestAnimationFrame(() => {
    if (!selected(expected) || source && (source.owner !== expected.owner || source.runId !== expected.runId ||
        source.attentionId !== expected.attentionId)) return
    const editor = expected.editor.current
    if (!editor?.isConnected) return
    const card = expected.decision && expected.blocking
    if (card && card.isConnected && card.getClientRects().length) {
      card.scrollIntoView({ block: "nearest", inline: "nearest" })
      card.focus({ preventScroll: true })
    } else if (!editor.disabled) editor.focus({ preventScroll: true })
  })
}

/** Listen only while Arcade is mounted. A successful old projection, a
 * generic refresh and a failed run are never completion announcements. */
export function useArcadeAgent(): AgentSignal {
  const chat = useSyncExternalStore(subscribeAgentState, snapshot, empty)
  // Keep the floating game above the selected composer, including multiline drafts.
  // Only a pixel measurement crosses the boundary. No polling or draft reads.
  const [composerInset,setComposerInset] = useState(0)
  const form = chat?.form
  useLayoutEffect(() => {
    const box = form?.current
    if (!box || typeof ResizeObserver === "undefined") { setComposerInset(0); return }
    const measure = () => {
      const bounds = box.getBoundingClientRect()
      setComposerInset(bounds.height && bounds.top > 0 ? Math.ceil(window.innerHeight - bounds.top + 10) : 0)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(box)
    window.addEventListener("resize", measure)
    measure()
    return () => { observer.disconnect(); window.removeEventListener("resize", measure) }
  }, [form,chat?.conversationId])
  const [alreadyShown] = useState(() => deliveredAttention)
  const observed = useRef<AgentSource | null>(null)
  const [finished, setFinished] = useState<{ run: AgentSource; id: string }>()
  useLayoutEffect(() => {
    if (chat?.attentionId) deliveredAttention = chat.attentionId
    if (!chat || chat.unsuccessful || !chat.runId || !selected(chat)) observed.current = null
    else if (chat.liveId) observed.current = chat
    else if (observed.current?.owner !== chat.owner || observed.current?.runId !== chat.runId) observed.current = null
  }, [chat])
  useLayoutEffect(() => {
    function onChange(event: Event) {
      const done = (event as CustomEvent).detail?.completedRun
      const run = observed.current
      if (!run || !done || source?.owner !== run.owner || source.runId !== run.runId ||
        source.decision || source.unsuccessful || !selected(source) || done.workspaceId !== source.workspaceId ||
        done.conversationId !== source.conversationId || done.runId !== run.runId) return
      observed.current = null
      setFinished({ run, id: "finished-" + ++serial })
    }
    window.addEventListener("codevalanche-conversations-changed", onChange)
    return () => window.removeEventListener("codevalanche-conversations-changed", onChange)
  }, [])
  const onFocusAgent = () => { if (chat) focusChat(chat) }
  if (!chat) return { agentState: "idle", onFocusAgent }
  const shared = {
    workshopDock: chat.workshopDock, composerInset, onFocusAgent,
    agentConversationId: conversationKey(chat), agentReady: chat.ready,
    onLaunchInAgent: (prompt: string, move?: (conversation: string) => void) => source === chat && !chat.running && !chat.decision && !!chat.action.current &&
      generateGame({ prompt, agentConversationId: conversationKey(chat), onMaterialized: move }),
    generatedLevel: chat.generatedLevel, generatedRequestId: chat.generatedRequestId,
  }
  if (chat.attentionId && chat.attentionId !== alreadyShown) {
    return { ...shared, agentState: "needs_attention", agentEventId: chat.attentionId, agentReason: chat.agentReason,
      ...(chat.decision?.startsWith("run-decision:question:") ? { agentQuestion: true } : {}) }
  }
  if (finished && !chat.unsuccessful && !chat.decision && finished.run.owner === chat.owner &&
    finished.run.workspaceId === chat.workspaceId && finished.run.conversationId === chat.conversationId &&
    finished.run.runId === chat.runId) {
    return { ...shared, agentState: "finished", agentEventId: finished.id }
  }
  return { ...shared, agentState: chat.running ? "working" : "idle", agentEventId: chat.workId }
}
