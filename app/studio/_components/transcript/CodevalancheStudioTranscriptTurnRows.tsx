"use client"

import { AgentRunManualCompaction } from "../CodevalancheAgentRunSteps"
import { SuggestedTasks, useSuggestedTaskChat } from "../CodevalancheSuggestedTasks"
import { SuggestedPromptContext } from "../SuggestedPromptContext"
import { memo, useInsertionEffect, useRef, useState } from "react"
import { renderCodevalancheStudioConversationTurn } from "../codevalancheStudioChatTranscriptRow"
import type { CodevalancheStudioChatPanelProps } from "../codevalancheStudioChatPanelProps"
import type { CodevalancheWorkspaceAgentLoopRun } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheAgentStudioRunHistoryItem } from "@/lib/agent/codevalancheAgentStudioProjection.ts"
import { codevalancheTranscriptTurnRenderKeys } from "./transcriptTurnRenderKey"
import { markCodevalancheTranscriptTurnsAnsweredBelow } from "./transcriptTurnAnsweredBelow.ts"
import { resolveCodevalancheStudioSteerContinuations } from "../containers/codevalancheStudioSteerContinuation.ts"
import { markCodevalancheTranscriptTurnsBeforeLatestTurn } from "./codevalancheTranscriptChangedFilesPlacement.ts"
import { CodevalancheStudioNewMessagesDivider } from "./CodevalancheStudioNewMessagesDivider"
import { useCodevalancheChatNewMarkerState } from "./useCodevalancheChatNewMarker"
import { readCodevalancheAgentReportTurn, type CodevalancheStudioAgentReport } from "./codevalancheAgentReportTurns"
import { CodevalancheStudioAgentReportsGroup } from "../CodevalancheStudioAgentReportsGroup"
import { CodevalancheStudioToAgentLine } from "../CodevalancheStudioToAgentLine"
import { useCodevalancheStudioCoordinator } from "../codevalancheStudioCoordinatorContext.tsx"
import { isCodevalancheStudioCoordinatorQuietRow } from "../codevalancheStudioCoordinatorChatForms.ts"
import { projectCodevalancheStudioPeerMessagePresentation } from "../codevalancheStudioPeerMessagePresentation"
import { buildScopedTranscriptAnchorId } from "./markerResolution"
import {
  CODEVALANCHE_TRANSCRIPT_ROW_COMPARE_DEPTH,
  CODEVALANCHE_TRANSCRIPT_ROW_PANEL_FIELDS,
  isSameCodevalancheTranscriptTurnRow,
  isSameTranscriptRowValue,
} from "./transcriptTurnRowMemo"

type RowOptions = Parameters<typeof renderCodevalancheStudioConversationTurn>[0]
type Turn = RowOptions["turn"]
type ForkMaps = Pick<RowOptions, "transcriptOriginLabelByEntryId" | "transcriptOriginPresentation">
type PerRowRunProps = Pick<RowOptions, "rowWorkspaceRun" | "rowDesktopRun" | "rowAttachmentDeliveryRun">
type DerivedSharedFields = Pick<RowOptions, "conversationWorkspaceId" | "projectsAttentionDiscovery" | "readConversationForReview">
type Shared = Omit<RowOptions, "turn" | keyof ForkMaps | keyof PerRowRunProps>
type ListOptions = Omit<Shared, "input" | keyof DerivedSharedFields> & {
  input: RowOptions["input"] & Partial<Pick<CodevalancheStudioChatPanelProps, "conversation" | "agentLoopHistory" | "desktopAgentRunHistory">>
}
type Handler = (...args: unknown[]) => unknown
const ADJACENT_DISPATCH_MS = 2 * 60_000

function extractServerEntryRunId(entry: { id: string; relatedId: string | null }): string {
  const relatedId = entry.relatedId?.trim() || ""
  if (relatedId.startsWith("agent-loop:")) return relatedId.slice("agent-loop:".length)
  if (relatedId) return relatedId
  return entry.id.startsWith("agent-loop:") ? entry.id.slice("agent-loop:".length) : ""
}

type RowProps = {
  turn: Turn
  shared: Shared
  forkMaps: ForkMaps
  /** What the row reads from `forkMaps`, which is rebuilt on every panel render. */
  originLabel: string | undefined
  forkDivider: { readonly sourceTitle: string | null } | undefined
  answeredBelow: boolean
  /** §5b.7: where "See what followed" leads from this intervention, when the run proved it. */
  continuationTargetId: string | null
  /** §5b.2: a message of the person's stands below: the turn's changed files fold to one line. */
  beforeLatestTurn: boolean
  rowWorkspaceRun: CodevalancheWorkspaceAgentLoopRun | null
  rowDesktopRun: CodevalancheAgentStudioRunHistoryItem | null
  rowAttachmentDeliveryRun: CodevalancheAgentStudioRunHistoryItem | null
}

const CodevalancheStudioTranscriptTurnRow = memo(
  function CodevalancheStudioTranscriptTurnRow({
    turn,
    shared,
    forkMaps,
    answeredBelow,
    continuationTargetId,
    beforeLatestTurn,
    rowWorkspaceRun,
    rowDesktopRun,
    rowAttachmentDeliveryRun,
  }: RowProps) {
    return renderCodevalancheStudioConversationTurn({
      ...shared,
      ...forkMaps,
      turn,
      answeredBelow,
      continuationTargetId,
      beforeLatestTurn,
      rowWorkspaceRun,
      rowDesktopRun,
      rowAttachmentDeliveryRun,
    })
  },
  isSameCodevalancheTranscriptTurnRow,
)

/** A handler that always calls the latest render's, so a row that did not render again never holds a stale one. */
function stableHandler(handlers: Map<string, Handler>, key: string, read: () => unknown): Handler {
  let handler = handlers.get(key)
  if (!handler) {
    handler = (...args) => (read() as Handler)(...args)
    handlers.set(key, handler)
  }
  return handler
}

/**
 * The rendered window of a transcript, one memoized row per turn (#170).
 *
 * A streamed word or the elapsed clock re-renders the chat panel with new props
 * and new inline handlers; only the live row has anything new to show. The rows
 * get the panel fields they read, with every handler swapped for one stable
 * handler that calls the latest, and those shared options are reused while
 * they are unchanged -- so a settled row (and its Markdown, diff card and steps
 * line) renders again only when its own turn, fork label or one of those fields
 * changes.
 */
export function CodevalancheStudioTranscriptTurnRows({
  turns,
  transcriptOriginLabelByEntryId,
  transcriptOriginPresentation,
  suggestedRun,
  includeFirstPrompt,
  ...options
}: ListOptions & ForkMaps & {
  turns: readonly Turn[]
  suggestedRun?: string | null
  includeFirstPrompt?: boolean
}) {
  const latest = useRef(options)
  useInsertionEffect(() => {
    latest.current = options
  })
  const [handlers] = useState(() => new Map<string, Handler>())
  const [readConversationForReview] = useState(() => () => latest.current.input.conversation)
  const reused = useRef<Shared | null>(null)
  const panelFields: Record<string, unknown> = {}
  for (const field of CODEVALANCHE_TRANSCRIPT_ROW_PANEL_FIELDS) {
    const value = options.input[field]
    panelFields[field] = typeof value === "function"
      ? stableHandler(handlers, `input.${field}`, () => latest.current.input[field])
      : value
  }
  const conversationWorkspaceId = options.input.conversation?.workspaceId ?? null
  const next: Record<string, unknown> = {
    ...options,
    input: panelFields,
    conversationWorkspaceId,
    projectsAttentionDiscovery: options.input.conversation?.projectsAttentionDiscovery,
    readConversationForReview,
  }
  for (const [key, value] of Object.entries(options)) {
    if (typeof value === "function") next[key] = stableHandler(handlers, key, () => (latest.current as Record<string, unknown>)[key])
  }
  // Compared by content once here, so each row compares the result by identity.
  const shared = reused.current && isSameTranscriptRowValue(reused.current, next, CODEVALANCHE_TRANSCRIPT_ROW_COMPARE_DEPTH)
    ? reused.current
    : next as Shared
  reused.current = shared
  const forkMaps = { transcriptOriginLabelByEntryId, transcriptOriginPresentation }
  const workspaceRunsById = new Map<string, CodevalancheWorkspaceAgentLoopRun>()
  for (const run of options.input.agentLoopHistory ?? []) {
    if (!workspaceRunsById.has(run.id)) workspaceRunsById.set(run.id, run)
  }
  const desktopRunsById = new Map<string, CodevalancheAgentStudioRunHistoryItem>()
  const desktopRunsByScope = new Map<string, CodevalancheAgentStudioRunHistoryItem>()
  const attachmentWorkspaceId = options.input.selectedWorkspace?.id || conversationWorkspaceId || ""
  const activeConversationId = options.input.conversationId ?? ""
  for (const run of options.input.desktopAgentRunHistory ?? []) {
    if (!desktopRunsById.has(run.runId)) desktopRunsById.set(run.runId, run)
    if (attachmentWorkspaceId && activeConversationId && run.workspaceId === attachmentWorkspaceId && run.conversationId === activeConversationId) {
      if (!desktopRunsByScope.has(run.runId)) desktopRunsByScope.set(run.runId, run)
    }
  }
  // The "New" line (owner, 8 Nov 2026): above the first answer that arrived
  // since the person last looked, in the Coordinator chat and the side chat alike.
  // "While you were away" is one line under the Coordinator's header (§5b.7, the one surface since 5 Dec 2026).
  const { id: newAnchor } = useCodevalancheChatNewMarkerState(options.conversationKey, turns)
  // In the Coordinator's own chat, agents' reports that follow each other fold
  // into one quiet line ("5 agents reported"); the Coordinator's summary is
  // what the owner reads (Maintainer, 16 Nov 2026, from Claude's project chat).
  const coordinator = useCodevalancheStudioCoordinator()
  const foldReports = Boolean(coordinator?.conversationId) && coordinator?.conversationId === options.input.conversationId
  const rows = []
  let newLineShown = false
  let reports: { key: string; items: CodevalancheStudioAgentReport[] } | null = null
  const flushReports = () => {
    if (reports) rows.push(<CodevalancheStudioAgentReportsGroup key={`agent-reports-${reports.key}`} reports={reports.items} />)
    reports = null
  }
  const taskChat = useSuggestedTaskChat()
  const firstPrompt = includeFirstPrompt && taskChat ? turns.findIndex(turn => turn.role === "user") : -1
  let answeredRuns: Set<string> | undefined
  const compactions = new Set<string>()
  const suggestions = new Map<string, number>()
  if (suggestedRun !== undefined) {
    turns.forEach((turn, index) => {
      if (turn.role === "assistant" && turn.runId && turn.terminalVerdict === "success") suggestions.set(turn.runId, index)
    })
  }
  const keys = codevalancheTranscriptTurnRenderKeys(turns)
  const answeredBelow = markCodevalancheTranscriptTurnsAnsweredBelow(turns)
  const continuations = resolveCodevalancheStudioSteerContinuations(turns)
  const beforeLatestTurn = markCodevalancheTranscriptTurnsBeforeLatestTurn(turns)
  for (let index = 0; index < turns.length; index++) {
    const turn = turns[index]!
    // A queued command can leave a local empty answer that would draw its steps again.
    if (turn.role === "assistant" && !turn.serverEntry && turn.runId && compactions.has(turn.runId) && !turn.body.trim()) continue
    const entryId = turn.serverEntry?.id
    if (!newLineShown && newAnchor !== null && turn.id === newAnchor) {
      newLineShown = true
      flushReports()
      rows.push(<CodevalancheStudioNewMessagesDivider key="codevalanche-chat-new-divider" />)
    }
    // B2: the Coordinator's own chat shows only its forms; heartbeat and admin rows stay in its record.
    if (foldReports && isCodevalancheStudioCoordinatorQuietRow(turn.serverEntry)) continue
    const report = foldReports ? readCodevalancheAgentReportTurn(turn, options.chatTranscriptSurfaceId) : null
    if (report) {
      if (reports) reports.items.push(report)
      else reports = { key: keys[index]!, items: [report] }
      continue
    }
    flushReports()
    const receipt = foldReports ? turn.serverEntry : null
    const action = receipt?.projectsAction
    const followingTurn = turns[index + 1]
    const delivery = followingTurn?.serverEntry
    if (action && entryId && delivery && action.coordinatorConversationId === options.input.conversationId
      && (action.action === "start" || action.action === "delegate" || action.action === "handoff")
      && followingTurn.id !== newAnchor && !followingTurn.steerSegment && !transcriptOriginPresentation.dividers.has(delivery.id)) {
      const elapsed = Date.parse(delivery.createdAt ?? "") - Date.parse(receipt?.createdAt ?? "")
      const peer = elapsed >= 0 && elapsed <= ADJACENT_DISPATCH_MS
        ? projectCodevalancheStudioPeerMessagePresentation(delivery.id, delivery.body) : null
      if (peer?.direction === "sent" && peer.peerConversationId === action.conversationId) {
        const surfaceId = options.chatTranscriptSurfaceId
        // Keep both history anchors on the one row. The activity ledger still owns the receipt's details.
        rows.push(<div key={keys[index + 1]} data-chat-row="line" className="relative" id={buildScopedTranscriptAnchorId(surfaceId, delivery.id)}>
          <span id={buildScopedTranscriptAnchorId(surfaceId, entryId)} aria-hidden className="pointer-events-none absolute start-0 top-0 size-px" />
          <CodevalancheStudioToAgentLine conversationId={options.input.conversationId}
            to={{ conversationId: peer.peerConversationId, title: peer.peerTitle }} body={peer.body} createdAt={delivery.createdAt} />
        </div>)
        index++
        continue
      }
    }
    const serverEntry = turn.serverEntry
    const localEntry = turn.localEntry
    const runId = serverEntry
      ? extractServerEntryRunId(serverEntry)
      : localEntry?.runId?.trim() || ""
    const rowWorkspaceRun = runId ? workspaceRunsById.get(runId) ?? null : null
    const rowDesktopRun = runId ? desktopRunsById.get(runId) ?? null : null
    let rowAttachmentDeliveryRun: CodevalancheAgentStudioRunHistoryItem | null = null
    if (serverEntry && serverEntry.kind === "user") {
      const deliveryRunId = rowDesktopRun?.runId ?? rowWorkspaceRun?.id ?? serverEntry.relatedId ?? ""
      if (deliveryRunId) rowAttachmentDeliveryRun = desktopRunsByScope.get(deliveryRunId) ?? null
    } else if (!serverEntry && localEntry && localEntry.role === "user" && localEntry.runId) {
      rowAttachmentDeliveryRun = desktopRunsByScope.get(localEntry.runId) ?? null
    }
    const row = (
      <CodevalancheStudioTranscriptTurnRow
        key={keys[index]}
        turn={turn}
        shared={shared}
        forkMaps={forkMaps}
        originLabel={entryId === undefined ? undefined : transcriptOriginLabelByEntryId.get(entryId)}
        forkDivider={entryId === undefined ? undefined : transcriptOriginPresentation.dividers.get(entryId)}
        answeredBelow={answeredBelow[index]!}
        continuationTargetId={continuations.get(turn.id) ?? null}
        beforeLatestTurn={beforeLatestTurn[index]!}
        rowWorkspaceRun={rowWorkspaceRun}
        rowDesktopRun={rowDesktopRun}
        rowAttachmentDeliveryRun={rowAttachmentDeliveryRun}
      />
    )
    rows.push(index === firstPrompt
      ? <SuggestedPromptContext.Provider key={keys[index]} value>{row}</SuggestedPromptContext.Provider>
      : row)
    if (turn.role === "user" && turn.body.trim() === "/compact" && rowDesktopRun
      && (rowDesktopRun.nativeRunStatus ?? rowDesktopRun.status) === "finished") {
      // A reply already draws its own steps, including any automatic compactions.
      answeredRuns ??= new Set(turns.flatMap(item => item.role === "assistant" && item.runId && item.body.trim() ? [item.runId] : []))
      if (!answeredRuns.has(runId) && !compactions.has(runId)) {
        compactions.add(runId)
        rows.push(<AgentRunManualCompaction key={"compact:" + runId} runId={runId} />)
      }
    }
    if (turn.runId && suggestions.get(turn.runId) === index) {
      rows.push(<SuggestedTasks key={"suggestion:" + turn.runId} runId={turn.runId} historical={turn.runId !== suggestedRun} />)
    }
  }
  flushReports()
  return rows
}
