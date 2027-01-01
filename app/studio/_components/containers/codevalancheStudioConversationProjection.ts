import type { StudioChatRunLocalEntry } from "../../_state/studioReducer.ts"
import type { CodevalancheAgentDefaultChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import type { CodevalancheStudioChatPendingAttachment } from "../codevalancheStudioChatPanelShared.ts"
import type {
  CodevalancheWorkspaceConversationEntry,
} from "../../../../lib/codevalanche/workspace/workspaceSchemas.ts"
import type { CodevalancheStudioAgentLiveStatus } from "../runningAgentProgressModel.ts"
import { isCodevalancheDesktopAgentRunLiveStatus } from "./codevalancheDesktopAgentRunStorage.ts"
import {
  expandCodevalancheStudioSteerSegments,
  resolveCodevalancheStudioSteerSegmentSource,
  type CodevalancheStudioSteerSegmentPosition,
} from "./codevalancheStudioSteerSegments.ts"

export type CodevalancheStudioConversationTerminalVerdict =
  | "success"
  | "warning"
  | "blocked"
  | "error"
  | null

export type CodevalancheStudioConversationProjectedTurn = {
  id: string
  role: "user" | "assistant"
  title: string
  body: string
  createdAt: string
  modelId?: string
  modelChoice?: CodevalancheAgentDefaultChoice
  runId: string | null
  source: "server" | "optimistic"
  serverEntryId: string | null
  localEntryId: string | null
  liveStatus: CodevalancheStudioAgentLiveStatus | null
  terminalVerdict: CodevalancheStudioConversationTerminalVerdict
  /** Set only on a piece of an answer that steered messages split (item 2). */
  steerSegment?: CodevalancheStudioSteerSegmentPosition
}

export type CodevalancheStudioConversationReadModelTurn = CodevalancheStudioConversationProjectedTurn & {
  serverEntry: CodevalancheWorkspaceConversationEntry | null
  localEntry: StudioChatRunLocalEntry | null
}

type CodevalancheStudioConversationReadModelItem =
  | { kind: "chat_turn"; turn: CodevalancheStudioConversationReadModelTurn }
  | { kind: "server_event"; entry: CodevalancheWorkspaceConversationEntry }

type CodevalancheStudioConversationReadModel = {
  items: CodevalancheStudioConversationReadModelItem[]
  turns: CodevalancheStudioConversationReadModelTurn[]
  serverEvents: CodevalancheWorkspaceConversationEntry[]
}

/** The pending user's existing bubble, expressed as a current-run outbox turn. */
export function buildCodevalancheStudioPendingPromptEntry(input: {
  isRunningAgent: boolean
  pendingPrompt: string | null
  pendingPromptCreatedAt: string | null
  pendingPromptAttachments: readonly CodevalancheStudioChatPendingAttachment[]
  desktopAgentProjection?: { runId?: string | null; status?: string | null; nativeRunStatus?: string | null; modelChoice?: CodevalancheAgentDefaultChoice } | null
  selectedChatModel?: { id: string } | null
}, localEntries: readonly StudioChatRunLocalEntry[], title: string): StudioChatRunLocalEntry | undefined {
  if (!input.isRunningAgent || !input.pendingPrompt || !input.pendingPromptCreatedAt) return undefined
  const projection = input.desktopAgentProjection
  const runId = (isCodevalancheDesktopAgentRunLiveStatus(projection?.nativeRunStatus ?? projection?.status) ? projection?.runId : null)
    || localEntries.findLast((entry) => entry.role === "assistant" && entry.runId && readLocalLiveStatus(entry.status))?.runId
  if (!runId) return undefined
  const localRun = localEntries.findLast((entry) => entry.runId === runId && "modelChoice" in entry)
  const modelChoice = (projection?.runId === runId ? projection.modelChoice : undefined)
    || (localRun && "modelChoice" in localRun ? localRun.modelChoice : undefined)
  return {
    id: "pending-agent-prompt", role: "user", title, body: input.pendingPrompt,
    createdAt: input.pendingPromptCreatedAt,
    ...(modelChoice ? { modelChoice } : { modelId: input.selectedChatModel?.id || "" }), runId,
  }
}

export function isCodevalancheStudioPendingPromptRepresented(input: {
  turns: readonly CodevalancheStudioConversationReadModelTurn[]
  prompt: string | null | undefined
  createdAt?: string | null
  runId?: string | null
}): boolean {
  if (!input.prompt) return false
  const runId = input.runId?.trim()
  return input.turns.some((turn) => {
    if (turn.role !== "user") return false
    if (runId && turn.runId === runId) return true
    return turn.body === input.prompt && (!input.createdAt || turn.createdAt === input.createdAt || turn.localEntry?.createdAt === input.createdAt)
  })
}

type ProjectionServerEntry = Pick<
  CodevalancheWorkspaceConversationEntry,
  "kind" | "title" | "body" | "createdAt" | "relatedId" | "status"
> & Partial<Pick<CodevalancheWorkspaceConversationEntry, "steerSegments" | "steerSegmentLead" | "projectsAction">> & { id?: string }

type ProjectionLocalEntry = Pick<
  StudioChatRunLocalEntry,
  | "id"
  | "role"
  | "title"
  | "body"
  | "createdAt"
  | "modelId"
  | "runId"
  | "status"
  | "assistantTechnicalStatus"
  | "steerSegments"
  | "steerSegmentLead"
> & { modelChoice?: CodevalancheAgentDefaultChoice }

/**
 * Builds the one chat-turn read model used by Studio consumers.
 *
 * The server ledger wins after acknowledgement. Optimistic entries can only
 * match it through stable message or run identity; body text and timestamps
 * are deliberately never identities because repeated prompts are valid turns.
 */
export function projectCodevalancheStudioConversationTurns(input: {
  serverEntries: readonly ProjectionServerEntry[]
  localEntries: readonly ProjectionLocalEntry[]
  now?: string
}): CodevalancheStudioConversationProjectedTurn[] {
  // `anchorAt`: the earliest time this turn carries, counting the optimistic
  // copy it absorbed (see ORDER below). Never shown; only a run's anchor reads it.
  const projected: Array<CodevalancheStudioConversationProjectedTurn & { ordinal: number; anchorAt: string }> = []
  const serverIndexByIdentity = new Map<string, number>()
  const pendingProjectsCorrections = new Map<string, number[]>()
  // #75: the server copy each turn shows, for the steer cut it keeps after a reload.
  const serverEntryByTurnId = new Map<string, ProjectionServerEntry>()

  const serverEntries = dedupeServerEntriesByStableId(input.serverEntries), takenTogether = readWaitingTakenTogether(serverEntries)
  for (const entry of serverEntries) {
    if (isCodevalancheStudioInternalConversationTurnBody(entry) || isCodevalancheCloseToLimitMessage(entry) || takenTogether.has(entry)) continue
    const role = readServerEntryRole(entry.kind)
    if (!role) continue
    const identities = buildServerEntryIdentities(entry, role)
    let duplicateIndex = identities
      .map((identity) => serverIndexByIdentity.get(identity))
      .find((index): index is number => index !== undefined)
    // SOL-24n 0028: a correction's two copies (steer row, delivered row) find each other once; the
    // pair is then used up, so two steers or two deliveries of the same words stay two messages.
    const correction = readCoordinatorCorrectionKey(entry, role)
    if (correction && duplicateIndex === undefined) {
      const partner = `${CORRECTION_PARTNER[correction.kind]}:${correction.key}`
      if (correction.kind === "queued" || correction.kind === "started") {
        const queued = correction.kind === "queued"
        const pending = pendingProjectsCorrections.get(partner)
        const partnerIndex = pending?.findIndex((index) => {
          const previousAt = projected[index]?.createdAt
          const waitedAt = queued ? entry.createdAt : previousAt
          const startedAt = queued ? previousAt : entry.createdAt
          return !!waitedAt && !!startedAt && startedAt.localeCompare(waitedAt) >= 0
        }) ?? -1
        if (pending && partnerIndex >= 0) {
          duplicateIndex = pending.splice(partnerIndex, 1)[0]
        } else {
          const key = correction.kind + ":" + correction.key
          const waiting = pendingProjectsCorrections.get(key)
          if (waiting) waiting.push(projected.length)
          else pendingProjectsCorrections.set(key, [projected.length])
        }
      } else {
        duplicateIndex = serverIndexByIdentity.get(partner)
        if (duplicateIndex !== undefined) serverIndexByIdentity.delete(partner)
        else identities.push(`${correction.kind}:${correction.key}`)
      }
    }
    if (duplicateIndex !== undefined) {
      const previous = projected[duplicateIndex]
      // SOL-24n 0028: the Coordinator's framed row stays the one shown, whichever copy came first.
      // D23 (1.1.77): a waiting correction never replaces the turn it started.
      if ((isCoordinatorDeliveredRowId(previous.id) && !isCoordinatorDeliveredRowId(entry.id)) || correction?.kind === "queued") {
        for (const identity of identities) serverIndexByIdentity.set(identity, duplicateIndex)
        continue
      }
      const serverEntryId = entry.id?.trim() || previous.serverEntryId || `legacy-server-turn:${duplicateIndex}`
      projected[duplicateIndex] = {
        ...previous,
        id: serverEntryId,
        title: entry.title,
        body: entry.body,
        createdAt: entry.createdAt,
        anchorAt: entry.createdAt,
        runId: entry.relatedId,
        serverEntryId,
        terminalVerdict: readServerTerminalVerdict(entry.status),
      }
      serverEntryByTurnId.set(serverEntryId, entry)
      for (const identity of identities) serverIndexByIdentity.set(identity, duplicateIndex)
      continue
    }
    const index = projected.length
    const serverEntryId = entry.id?.trim() || `legacy-server-turn:${index}`
    projected.push({
      id: serverEntryId,
      role,
      title: entry.title,
      body: entry.body,
      createdAt: entry.createdAt,
      modelId: "",
      runId: entry.relatedId,
      source: "server",
      serverEntryId,
      localEntryId: null,
      liveStatus: null,
      terminalVerdict: readServerTerminalVerdict(entry.status),
      ordinal: index,
      anchorAt: entry.createdAt,
    })
    serverEntryByTurnId.set(serverEntryId, entry)
    for (const identity of identities) {
      serverIndexByIdentity.set(identity, index)
    }
  }

  // The computer's clock was set back: a message above is from the future. The
  // host dates the next ones after it (`messages/moment.rs`); until its copy is
  // read, what this window wrote since stands under it too.
  const now = input.now ?? new Date().toISOString()
  const latest = [...serverEntries, ...input.localEntries]
    .reduce((last, entry) => entry.createdAt > last ? entry.createdAt : last, "")
  const localById = new Map<string, ProjectionLocalEntry>()
  for (const entry of input.localEntries) {
    // Local entries are authored for this visible chat; the server's legacy
    // prompt-frame ids never originate here. Their text is always displayable.
    localById.set(entry.id, latest > now && entry.createdAt <= now ? { ...entry, createdAt: latest } : entry)
  }

  for (const entry of localById.values()) {
    if (isCodevalancheCloseToLimitMessage(entry)) continue
    const matchingServerIndex = buildLocalEntryIdentities(entry)
      .map((identity) => serverIndexByIdentity.get(identity))
      .find((index): index is number => index !== undefined)
    if (matchingServerIndex !== undefined) {
      const canonical = projected[matchingServerIndex]
      if (canonical) {
        canonical.localEntryId = entry.id
        if (entry.modelChoice) {
          canonical.modelChoice = entry.modelChoice
          delete canonical.modelId
        } else canonical.modelId ||= entry.modelId
        if (entry.createdAt.localeCompare(canonical.anchorAt) < 0) canonical.anchorAt = entry.createdAt
      }
      continue
    }

    projected.push({
      id: entry.id,
      role: entry.role,
      title: entry.title,
      body: entry.body,
      createdAt: entry.createdAt,
      ...(entry.modelChoice ? { modelChoice: entry.modelChoice } : { modelId: entry.modelId }),
      runId: entry.runId?.trim() || null,
      source: "optimistic",
      serverEntryId: null,
      localEntryId: entry.id,
      liveStatus: readLocalLiveStatus(entry.status),
      terminalVerdict: readLocalTerminalVerdict(entry),
      ordinal: projected.length,
      anchorAt: entry.createdAt,
    })
  }

  // ORDER. A turn's place is decided by its RUN first and its clock second.
  //
  // Timestamps alone put the agent above the person who prompted it (the
  // owner's report, 2026-09-04: "agentul care se gandeste este deasupra
  // mesajului meu"). Two clocks write these rows — the browser stamps an
  // optimistic entry when Enter is pressed, the host stamps the persisted pair
  // when the run ends, and the persisted user message inherits the assistant's
  // own finish time whenever the queue request carried no submittedAt (every
  // pair in the owner's ledger shares one timestamp to the millisecond). Under
  // a plain time sort those ties, and any skew between the two clocks, are
  // free to invert an exchange that has only one true order: the prompt, then
  // the answer to it.
  //
  // So turns of one run travel together, anchored at the earliest time any of
  // them carries, and inside that run the user always precedes the assistant.
  // Other runless turns keep their own time and their insertion order.
  //
  // "Any of them" includes the optimistic copy a server turn absorbed. The live
  // answer a run streams into has no run id until the run ends, so it keeps the
  // browser's own stamp, taken just before the run was requested. A direct
  // run's admitted prompt is stamped by the host at `run.started`, after that.
  // Anchored at the host's stamp alone, the run sorted under its own live
  // answer whenever the conversation was read mid-run -- always on the first
  // turn of a new conversation, whose route mounts right after admission
  // (installed 0.2.8756, 4 Oct 2026: the narration above the prompt, "Working"
  // under it). The prompt's own copy says when it was sent; the run starts there.
  const runAnchor = new Map<string, string>()
  for (const turn of projected) {
    const runId = turn.runId?.trim()
    if (!runId) continue
    const anchor = runAnchor.get(runId)
    if (anchor === undefined || turn.anchorAt.localeCompare(anchor) < 0) {
      runAnchor.set(runId, turn.anchorAt)
    }
  }
  // Lot D — D3 (Q67): a message steered into a run is saved WITHOUT the run's
  // id on purpose (it must not replace the prompt it sits next to), so as a
  // runless turn it kept its own time -- after the run's anchor -- and landed
  // UNDER the run's answer, reading as a message nobody answered. It went into
  // that run, before its answer: once the run's answer is settled on screen,
  // the steer travels with the run, between its prompt and its answer, in the
  // order the steers were sent. While the answer still streams it keeps its
  // own time, under the live entry, where it was typed.
  const settledAnswerAtByRunId = new Map<string, string>()
  for (const turn of projected) {
    const runId = turn.runId?.trim()
    if (runId && turn.role === "assistant" && turn.liveStatus === null && !settledAnswerAtByRunId.has(runId)) {
      settledAnswerAtByRunId.set(runId, turn.createdAt)
    }
  }
  const steeredRunIdByTurn = new Map<(typeof projected)[number], string>()
  for (const turn of projected) {
    if (turn.role !== "user" || turn.runId?.trim()) continue
    const runId = readCodevalancheStudioSteeredMessageRunId(turn.id)
    if (runId && settledAnswerAtByRunId.has(runId)) steeredRunIdByTurn.set(turn, runId)
  }
  // A coordination message has no recipient run id. Its publication time can
  // still place it inside a settled recipient exchange; keep it between the
  // prompt and answer rather than moving the answer ahead of it with the run.
  const settledRunWindows: Array<{ runId: string; promptAt: string; answerAt: string }> = []
  for (const prompt of projected) {
    const runId = prompt.runId?.trim()
    if (!runId || prompt.role !== "user") continue
    const answerAt = settledAnswerAtByRunId.get(runId)
    if (answerAt) settledRunWindows.push({ runId, promptAt: prompt.createdAt, answerAt })
  }
  settledRunWindows.sort((left, right) => left.promptAt.localeCompare(right.promptAt))
  const peerRunIdByTurn = new Map<(typeof projected)[number], string>()
  const peerTurns = projected
    .filter((turn) => turn.role === "assistant" && !turn.runId?.trim() && /^(?:message:)?agent-coordination:/u.test(turn.id))
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  const activeWindows: typeof settledRunWindows = []
  let firstActiveWindow = 0
  let nextWindow = 0
  for (const turn of peerTurns) {
    while (nextWindow < settledRunWindows.length && settledRunWindows[nextWindow]!.promptAt.localeCompare(turn.createdAt) <= 0) {
      activeWindows.push(settledRunWindows[nextWindow]!)
      nextWindow += 1
    }
    // A later prompt may already be queued while the earlier run is still
    // answering. The oldest window remains the recipient until it settles.
    while (firstActiveWindow < activeWindows.length && activeWindows[firstActiveWindow]!.answerAt.localeCompare(turn.createdAt) < 0) {
      firstActiveWindow += 1
    }
    const recipient = activeWindows[firstActiveWindow]
    if (recipient) peerRunIdByTurn.set(turn, recipient.runId)
  }
  const sortRunOf = (turn: (typeof projected)[number]) =>
    turn.runId?.trim() || steeredRunIdByTurn.get(turn) || peerRunIdByTurn.get(turn) || ""
  // The run's prompt, then messages received or steered into it, then its answer.
  const runRank = (turn: (typeof projected)[number]) =>
    steeredRunIdByTurn.has(turn) || peerRunIdByTurn.has(turn) ? 1 : turn.role === "user" ? 0 : 2
  const ordered = projected
    .sort((left, right) => {
      const leftRun = sortRunOf(left)
      const rightRun = sortRunOf(right)
      const leftTime = (leftRun && runAnchor.get(leftRun)) || left.createdAt
      const rightTime = (rightRun && runAnchor.get(rightRun)) || right.createdAt
      const timeOrder = leftTime.localeCompare(rightTime)
      if (timeOrder !== 0) return timeOrder
      if (leftRun && leftRun === rightRun) {
        const roleOrder = runRank(left) - runRank(right)
        if (roleOrder !== 0) return roleOrder
        if (runRank(left) === 1 && runRank(right) === 1) {
          const sentOrder = left.createdAt.localeCompare(right.createdAt)
          if (sentOrder !== 0) return sentOrder
        }
      }
      return left.ordinal - right.ordinal
    })
    .map(({ ordinal: _ordinal, anchorAt: _anchorAt, ...turn }): CodevalancheStudioConversationProjectedTurn => turn)
  // Item 2: an answer that steered messages split is shown in the pieces its
  // run wrote around them (codevalancheStudioSteerSegments.ts). The server's
  // copy is split only while it still holds the same words (up to the last
  // mark, or starting with the final answer the local entry ended on);
  // otherwise it stays whole, between its prompt and the steers (Q67).
  // #75: after a reload no local entry knows the cut; the server's copy of the answer keeps it.
  return expandCodevalancheStudioSteerSegments(ordered, (turn) => {
    if (turn.role !== "assistant") return null
    const local = turn.localEntryId ? localById.get(turn.localEntryId) : undefined
    const fromLocal = local ? resolveCodevalancheStudioSteerSegmentSource(local, turn.body) : null
    const server = !fromLocal && turn.serverEntryId ? serverEntryByTurnId.get(turn.serverEntryId) : undefined
    return fromLocal ?? (server?.steerSegments?.length ? resolveCodevalancheStudioSteerSegmentSource(server, turn.body) : null)
  })
}

/**
 * Lot D — D3 (Q67): the run a steered message went into, read off its id.
 * The steer route writes `desktop-run-steer:<runId>:<messageId>` (a server
 * entry adds `message:` in front), and the composer's local copy carries the
 * same id; a queued row resent before its run was known has no run
 * (`desktop-run-steer:resend:<promptId>`). Null for every other message.
 */
export function readCodevalancheStudioSteeredMessageRunId(id: string | null | undefined): string | null {
  const value = (id ?? "").trim().replace(/^message:/u, "")
  const match = /^desktop-run-steer:([^:\s]+):[^:\s]+$/u.exec(value)
  if (!match || match[1] === "resend") return null
  return match[1]!
}

/**
 * Up to 1.1.93 a limit that was only close was saved as an assistant message.
 * It stopped nothing, so conversations that kept one no longer show it. A
 * reached limit once saved under the same id still shows.
 */
export function isCodevalancheCloseToLimitMessage(entry: { id?: string | null; body: string }): boolean {
  return /^(?:message:)?desktop-rate-limit-approaching-/u.test(entry.id?.trim() ?? "")
    && /^[^\n]* is close to its [^\n]*limit\b/u.test(entry.body.trimStart())
}

function isCodevalancheStudioInternalConversationTurnBody(
  entry: Pick<ProjectionServerEntry, "id" | "kind" | "title" | "body">,
): boolean {
  // Only the report's synthesized legacy prompt entries can carry these old
  // model-facing frames. Persisted messages have `message:` ids and arbitrary
  // user/assistant text, including complete XML examples; body shape alone
  // cannot make one of those messages internal.
  if (entry.kind !== "user" || entry.title !== "Prompt"
    || !/^(?:assistant-prompt:|agent-loop-prompt:)/u.test(entry.id ?? "")) return false
  const value = entry.body.trimStart()
  if (/^<tool_result\b[^>]*>[\s\S]*<\/tool_result>\s*$/iu.test(value)) return true
  for (const tag of ["codevalanche_typed_memory", "codevalanche_compacted_context"]) {
    const open = `<${tag}>`
    if (!value.startsWith(open)) continue
    const afterOpen = value.slice(open.length)
    // Old interrupted runs could leave an unclosed frame. A tag followed by
    // prose on the same line is an explanation, not that serialized frame.
    if (/^\r?\n/u.test(afterOpen) || afterOpen.includes(`</${tag}>`)) return true
  }

  // Unwrapped headers from the same retired prompt builders are scoped by the
  // entry provenance above, never by the words in a persisted user's message.
  return (
    /^Conversation so far\b/iu.test(value)
    || /##\s+Context compacted|Use the compacted context above as prior conversation state/iu.test(value)
  )
}

function dedupeServerEntriesByStableId(
  entries: readonly ProjectionServerEntry[],
): ProjectionServerEntry[] {
  const canonical: ProjectionServerEntry[] = []
  const indexById = new Map<string, number>()
  for (const entry of entries) {
    const id = entry.id?.trim() || ""
    if (!id) {
      canonical.push(entry)
      continue
    }
    const existingIndex = indexById.get(id)
    if (existingIndex === undefined) {
      indexById.set(id, canonical.length)
      canonical.push(entry)
      continue
    }
    canonical[existingIndex] = entry
  }
  return canonical
}

/**
 * Projects the complete Studio conversation once. Chat consumers render the
 * ordered `turns`; non-chat or intentionally hidden ledger entries remain
 * explicit `serverEvents` instead of being silently discarded or rendered as
 * duplicate chat bubbles.
 */
export function projectCodevalancheStudioConversationReadModel(input: {
  serverEntries: readonly CodevalancheWorkspaceConversationEntry[]
  localEntries: readonly StudioChatRunLocalEntry[]
  isServerChatTurn?: (entry: CodevalancheWorkspaceConversationEntry) => boolean
  /** Current same-run user prompt while its durable acknowledgement is pending. */
  pendingPromptEntry?: StudioChatRunLocalEntry
}): CodevalancheStudioConversationReadModel {
  const isServerChatTurn = input.isServerChatTurn || ((entry) => Boolean(readServerEntryRole(entry.kind)))
  const chatServerEntries: CodevalancheWorkspaceConversationEntry[] = []
  const serverEvents: CodevalancheWorkspaceConversationEntry[] = []

  for (const entry of input.serverEntries) {
    if (readServerEntryRole(entry.kind) && isServerChatTurn(entry)) {
      chatServerEntries.push(entry)
    } else {
      serverEvents.push(entry)
    }
  }

  const serverEntriesById = new Map(chatServerEntries.map((entry, index) => [
    entry.id?.trim() || `legacy-server-turn:${index}`,
    entry,
  ]))
  const pending = input.pendingPromptEntry
  const pendingRunId = pending?.runId?.trim()
  const hasPendingUser = pending && (
    input.localEntries.some((entry) => entry.role === "user" && (
      entry.id === pending.id || pendingRunId && entry.runId?.trim() === pendingRunId
    )) || chatServerEntries.some((entry) => entry.kind === "user" && pendingRunId && entry.relatedId?.trim() === pendingRunId)
  )
  const localEntries = pending?.role === "user" && !hasPendingUser ? [...input.localEntries, pending] : input.localEntries
  const localEntriesById = new Map(localEntries.map((entry) => [entry.id, entry]))
  const turns = projectCodevalancheStudioConversationTurns({
    serverEntries: chatServerEntries,
    localEntries,
  }).map((turn): CodevalancheStudioConversationReadModelTurn => ({
    ...turn,
    serverEntry: turn.serverEntryId ? serverEntriesById.get(turn.serverEntryId) || null : null,
    localEntry: turn.localEntryId ? localEntriesById.get(turn.localEntryId) || null : null,
  }))

  const serverOrdinalByEntry = new Map(input.serverEntries.map((entry, index) => [entry, index]))
  const localOrdinalByEntry = new Map(localEntries.map((entry, index) => [entry, index]))
  const items = [
    ...turns.map((turn) => ({
      item: { kind: "chat_turn" as const, turn },
      ordinal: turn.serverEntry
        ? serverOrdinalByEntry.get(turn.serverEntry) ?? 0
        : input.serverEntries.length + (turn.localEntry
          ? localOrdinalByEntry.get(turn.localEntry) ?? 0
          : 0),
    })),
    ...serverEvents.map((entry) => ({
      item: { kind: "server_event" as const, entry },
      ordinal: serverOrdinalByEntry.get(entry) ?? 0,
    })),
  ].sort((left, right) => {
    const leftItem = left.item
    const rightItem = right.item
    const leftCreatedAt = leftItem.kind === "chat_turn" ? leftItem.turn.createdAt : leftItem.entry.createdAt
    const rightCreatedAt = rightItem.kind === "chat_turn" ? rightItem.turn.createdAt : rightItem.entry.createdAt
    const timeOrder = leftCreatedAt.localeCompare(rightCreatedAt)
    return timeOrder !== 0 ? timeOrder : left.ordinal - right.ordinal
  }).map(({ item }) => item)

  return { items, turns, serverEvents }
}

function buildServerEntryIdentities(
  entry: Pick<ProjectionServerEntry, "id" | "relatedId" | "projectsAction" | "createdAt" | "body">,
  role: "user" | "assistant",
) {
  const identities: string[] = []
  const entryId = entry.id?.trim() || ""
  const messageId = entryId.startsWith("message:")
    ? entryId.slice("message:".length).trim()
    : ""
  if (messageId) identities.push(`message:${messageId}`)
  // Cloud test 1.1.10 (C4): an agent card is a turn of its own. It names the coordinator run that started the
  // agent, as the coordinator's answer does, so merging by run replaced one with the other and the card was gone.
  if (entry.projectsAction) return entryId ? [`entry:${entryId}`] : identities
  const runId = entry.relatedId?.trim()
  if (runId) identities.push(`run:${runId}:${role}`)
  // SOL-24n 0022: the run's prompt row carries the moment the person pressed Send (`promptCreatedAt`).
  if (runId && role === "user" && entry.createdAt) identities.push(unboundPromptIdentity(entry.createdAt, entry.body))
  // SOL-24n 0028 (1.1.75 R2, D23 coordinator): a Coordinator correction the agent's running turn took
  // is saved twice in the agent's chat -- by the steer route (`desktop-run-steer:<run>:<id>`, no run
  // id on purpose) and by Projects (`missions-delivered:<run>:<intent>`, the "From Coordinator" box).
  // The same words into the same run are one message.
  return identities
}

// D23 coordinator (1.1.77): a correction that came just after the agent's turn ended waits
// (`missions-queued:<inbox id>`, "for its next turn") and then starts that next turn, whose prompt
// row carries the same words. The waiting row and the turn it started are one message.
const CORRECTION_PARTNER = { steered: "delivered", delivered: "steered", queued: "started", started: "queued" } as const

function readCoordinatorCorrectionKey(entry: Pick<ProjectionServerEntry, "id" | "body" | "relatedId">, role: "user" | "assistant") {
  if (role !== "user") return null
  const messageId = (entry.id ?? "").trim().replace(/^message:/u, "")
  if (messageId.startsWith(COORDINATOR_DELIVERED_PREFIX)) {
    const run = messageId.slice(COORDINATOR_DELIVERED_PREFIX.length).split(":")[0]?.trim()
    return run ? { kind: "delivered" as const, key: `${run}:${entry.body.trim()}` } : null
  }
  if (messageId.startsWith(COORDINATOR_QUEUED_PREFIX)) return { kind: "queued" as const, key: entry.body.trim() }
  const run = readCodevalancheStudioSteeredMessageRunId(messageId)
  if (run) return { kind: "steered" as const, key: `${run}:${entry.body.trim()}` }
  const projectsRun = entry.relatedId?.trim()
  // A branch renumbers the turn's own row (`fork-`) and keeps the waiting row's id.
  return projectsRun?.startsWith(PROJECTS_RUN_PREFIX) && (messageId === "desktop-run-user:" + projectsRun || messageId.startsWith("fork-"))
    ? { kind: "started" as const, key: entry.body.trim() }
    : null
}

/**
 * F03: a turn takes every message that waits for the agent and joins them with a blank line
 * (`next_start` in the desktop engine). The waiting rows one started turn's words are made of,
 * whole and each used once: that turn shows them. A single message pairs with its turn as above.
 */
function readWaitingTakenTogether(entries: readonly ProjectionServerEntry[]): Set<ProjectionServerEntry> {
  const waiting: ProjectionServerEntry[] = [], started: ProjectionServerEntry[] = [], taken = new Set<ProjectionServerEntry>()
  for (const entry of entries) {
    const kind = readCoordinatorCorrectionKey(entry, readServerEntryRole(entry.kind) ?? "assistant")?.kind
    if (kind === "queued" && entry.body.trim()) waiting.push(entry)
    else if (kind === "started") started.push(entry)
  }
  if (waiting.length < 2) return taken
  const used = new Set<ProjectionServerEntry>()
  for (const turn of started.sort((left, right) => left.createdAt.localeCompare(right.createdAt))) {
    const before = waiting.filter(entry => !used.has(entry) && entry.createdAt.localeCompare(turn.createdAt) <= 0)
    const alone = before.find(entry => entry.body.trim() === turn.body.trim())
    const parts = alone ? [alone] : splitIntoWaiting(turn.body.trim(), before) ?? []
    for (const entry of parts) { used.add(entry); if (!alone) taken.add(entry) }
  }
  return taken
}

/** The waiting messages `text` is made of, in its order; null when any of it is somebody else's words. */
function splitIntoWaiting(text: string, waiting: readonly ProjectionServerEntry[]): ProjectionServerEntry[] | null {
  const tried = new Set<string>()
  for (const entry of waiting) {
    const words = entry.body.trim()
    if (tried.has(words) || !text.startsWith(words)) continue
    tried.add(words)
    const rest = text.slice(words.length)
    if (!rest) return [entry]
    const gap = /^\s*\n\n\s*/u.exec(rest)
    const others = gap ? splitIntoWaiting(rest.slice(gap[0].length), waiting.filter(other => other !== entry)) : null
    if (others) return [entry, ...others]
  }
  return null
}

const COORDINATOR_DELIVERED_PREFIX = "missions-delivered:"
const COORDINATOR_QUEUED_PREFIX = "missions-queued:"
/** The runs Projects starts (`MISSIONS_RUN` in the desktop engine). */
const PROJECTS_RUN_PREFIX = "run_missions_"

function isCoordinatorDeliveredRowId(id: string | null | undefined): boolean {
  return (id ?? "").trim().replace(/^message:/u, "").startsWith(COORDINATOR_DELIVERED_PREFIX)
}

function buildLocalEntryIdentities(entry: Pick<ProjectionLocalEntry, "id" | "runId" | "role" | "createdAt" | "body">) {
  const identities = [`message:${entry.id.trim()}`]
  const runId = entry.runId?.trim()
  if (runId) identities.push(`run:${runId}:${entry.role}`)
  // SOL-24n 0022 (campaign 1.1.75, D14 round 3): between admission and its receipt the server
  // already lists the run's prompt row while the person's own copy has no run id yet. The same
  // words stamped at the same millisecond are that one message, never two bubbles.
  else if (entry.role === "user" && entry.createdAt) identities.push(unboundPromptIdentity(entry.createdAt, entry.body))
  return identities
}

function unboundPromptIdentity(createdAt: string, body: string) {
  return `prompt:${createdAt.trim()}:${body.trim()}`
}

function readServerEntryRole(kind: CodevalancheWorkspaceConversationEntry["kind"]) {
  if (kind === "user") return "user" as const
  if (kind === "agent") return "assistant" as const
  return null
}

function readServerTerminalVerdict(
  status: CodevalancheWorkspaceConversationEntry["status"],
): CodevalancheStudioConversationTerminalVerdict {
  if (status === "success" || status === "warning" || status === "blocked") return status
  return null
}

function readLocalLiveStatus(status: StudioChatRunLocalEntry["status"]) {
  if (
    status === "thinking" ||
    status === "responding" ||
    status === "running_tool" ||
    status === "awaiting_approval"
  ) {
    return status
  }
  return null
}

function readLocalTerminalVerdict(
  entry: Pick<ProjectionLocalEntry, "status" | "assistantTechnicalStatus">,
): CodevalancheStudioConversationTerminalVerdict {
  if (entry.status === "error" || entry.assistantTechnicalStatus === "failed") return "error"
  if (entry.status === "done") return "success"
  return null
}
