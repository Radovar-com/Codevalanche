import type { AgentChatDesktopProtocolRunContext, RunAgentChatDesktopProtocolLifecycleInput } from "./agentChatDesktopProtocolRunLifecycle.ts"
import { formatCodevalancheRunStatusCopy } from "../../../../lib/localization/codevalancheRunStatusCopy.ts"
import type { StudioChatRunLocalEntry } from "../../_state/studioReducer.ts"
import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"
import type { CodevalancheAgentDefaultChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { isCodevalancheAgentDefaultRunChoice } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import { agentChatRunEntrySelection, agentChatRunSelectionTitle } from "./agentChatRunSelectionPresentation.ts"
import { carryCodevalancheStudioSteerSegments } from "./codevalancheStudioSteerSegments.ts"

export type AgentChatLifecycleEntryIds = {
  userEntryId: string
  assistantEntryId: string
}

/**
 * Publish the admitted identity before any voice-readable assistant delta.
 * The entry is bound as it is NOW, never as first built: when the run id
 * arrives late (with the result), deltas have already grown the body and
 * republishing the initial snapshot would erase them. A removed entry stays removed.
 */
export function bindAgentChatLifecycleAssistantRun(
  initial: readonly StudioChatRunLocalEntry[], current: readonly StudioChatRunLocalEntry[] | undefined, runId: string,
  publish: (entries: StudioChatRunLocalEntry[]) => void,
): void {
  const ids = new Set(initial.filter(entry => entry.role === "assistant").map(entry => entry.id))
  const bound = (current ?? []).filter(entry => ids.has(entry.id) && entry.runId !== runId).map(entry => ({ ...entry, runId }))
  if (bound.length) publish(bound)
}

export function buildAgentChatLifecycleEntryIds(input: {
  prefix: string
  draftId: string
}): AgentChatLifecycleEntryIds {
  return {
    userEntryId: `${input.prefix}-user-${input.draftId}`,
    assistantEntryId: `${input.prefix}-assistant-${input.draftId}`,
  }
}

export function buildAgentChatLifecycleInitialEntries(input: {
  draft: StudioChatRunPromptDraft
  entryIds: AgentChatLifecycleEntryIds
  assistantCreatedAt: string
  assistantTitle?: string
}): StudioChatRunLocalEntry[] {
  return [
    buildAgentChatLifecycleUserEntry({
      draft: input.draft,
      entryId: input.entryIds.userEntryId,
    }),
    buildAgentChatLifecycleAssistantEntry({
      entryId: input.entryIds.assistantEntryId,
      title: input.assistantTitle ?? agentChatRunSelectionTitle(input.draft),
      body: "",
      createdAt: input.assistantCreatedAt,
      ...agentChatRunEntrySelection(input.draft),
      status: "thinking",
    }),
  ]
}

export function buildAgentChatLifecycleCompletedEntries(input: {
  draft: StudioChatRunPromptDraft
  entryIds: AgentChatLifecycleEntryIds
  assistantBody: string
  assistantCreatedAt: string
  assistantEntryId?: string
  assistantTitle?: string
  assistantTechnicalStatus?: StudioChatRunLocalEntry["assistantTechnicalStatus"]
  modelId?: string
  runId?: string | null
}): StudioChatRunLocalEntry[] {
  const modelId = input.modelId ?? input.draft.modelId
  return [
    buildAgentChatLifecycleUserEntry({
      draft: input.draft,
      entryId: input.entryIds.userEntryId,
      ...agentChatRunEntrySelection(input.draft, modelId),
      runId: input.runId,
    }),
    buildAgentChatLifecycleAssistantEntry({
      entryId: input.assistantEntryId ?? input.entryIds.assistantEntryId,
      title: input.assistantTitle ?? agentChatRunSelectionTitle(input.draft),
      body: input.assistantBody,
      createdAt: input.assistantCreatedAt,
      ...agentChatRunEntrySelection(input.draft, modelId),
      runId: input.runId,
      assistantTechnicalStatus: input.assistantTechnicalStatus,
      status: "done",
    }),
  ]
}

export function buildAgentChatLifecycleFailureCleanupIds(entryIds: AgentChatLifecycleEntryIds): string[] {
  return [entryIds.userEntryId, entryIds.assistantEntryId]
}

// Lot E — E4 (Q103): the turn a person stopped stays as they saw it.
/**
 * The answer entry of a turn this view stopped. Named after the RUN, not the
 * draft, so every reader of the conversation's entries can tell that the run's
 * turn is already on screen (a run the poll then watches is not drawn a second
 * time: `drawAgentChatWatchedRunEvents`), and bound to the run, so the server's
 * copy of the turn (`run:<runId>:assistant`) takes its place once it is read.
 */
export function buildAgentChatStoppedTurnAssistantEntryId(runId: string): string {
  return `desktop-stopped-assistant-${runId.trim()}`
}

/**
 * Lot fidelity F-C (9 Oct 2026): the answer entry of a turn whose run ENDED
 * while this view followed it (finished with its answer, or interrupted and
 * waiting for the person's choice), kept as the person read it until the
 * server's copy of the turn (`run:<runId>:assistant`) is on screen and takes
 * its place by run identity.
 *
 * RETIRED HERE: dropping the turn's local copy at the end and asking the page
 * once. The server writes `run.finished` first and the turn's transcript only
 * after it (`runs/[runId]/run/route.ts`: execute, then persist); a read landing
 * in between left the prompt with no answer under it, and the one read per run
 * was spent. Named after the run, like a stopped turn, so the bounded re-read
 * (`agentChatSettledRunTranscriptRead.ts`) finds it.
 */
export function buildAgentChatKeptTurnAssistantEntryId(runId: string): string {
  return `desktop-kept-assistant-${runId.trim()}`
}

/** The runs whose ended turn this view keeps (`buildAgentChatKeptTurnAssistantEntryId`), oldest first. */
export function readAgentChatKeptSettledTurnRunIds(
  entries: ReadonlyArray<{ readonly id: string; readonly role: string; readonly runId?: string | null; readonly createdAt?: string }>,
): string[] {
  return readAgentChatTurnRunIdsByEntryId(entries, [buildAgentChatKeptTurnAssistantEntryId])
}

/** Every run whose turn this view keeps until the server's copy is read -- stopped or ended -- oldest first. */
export function readAgentChatKeptTurnRunIds(
  entries: ReadonlyArray<{ readonly id: string; readonly role: string; readonly runId?: string | null; readonly createdAt?: string }>,
): string[] {
  return readAgentChatTurnRunIdsByEntryId(entries, [buildAgentChatStoppedTurnAssistantEntryId, buildAgentChatKeptTurnAssistantEntryId])
}

function readAgentChatTurnRunIdsByEntryId(
  entries: ReadonlyArray<{ readonly id: string; readonly role: string; readonly runId?: string | null; readonly createdAt?: string }>,
  entryIdOf: ReadonlyArray<(runId: string) => string>,
): string[] {
  return entries
    .filter((entry) => entry.role === "assistant" && Boolean(entry.runId?.trim())
      && entryIdOf.some((build) => entry.id === build(entry.runId!)))
    .sort((left, right) => (left.createdAt ?? "").localeCompare(right.createdAt ?? ""))
    .map((entry) => entry.runId!.trim())
}

/**
 * What a turn the person stopped keeps (Q103). Before, a Stop removed the turn
 * the person had been reading -- the interim messages, the answer so far --
 * and left the prompt with a bare "Canceled 0s" under it until something read
 * the server's copy. Now the turn stays: the prompt, bound to the run, and the
 * words shown so far with "The run was stopped." under them -- the sentence the
 * server's copy ends with (`_runtimeTranscript.ts`) -- no longer being written.
 * `stopSentence` is passed in English, as a transcript body is stored; the
 * conversation renders it in the reader's language.
 */
export function buildAgentChatLifecycleStoppedEntries(input: {
  draft: StudioChatRunPromptDraft
  entryIds: AgentChatLifecycleEntryIds
  runId: string
  /** What the turn showed when it was stopped. */
  shownBody: string
  /** Item 2: where steered messages cut `shownBody`; the stopped turn keeps the cut. */
  shownSteerSegments?: StudioChatRunLocalEntry["steerSegments"]
  stopSentence: string
  assistantCreatedAt: string
}): StudioChatRunLocalEntry[] {
  const body = appendAgentChatStoppedTurnSentence(input.shownBody, input.stopSentence)
  return [
    buildAgentChatLifecycleUserEntry({
      draft: input.draft,
      entryId: input.entryIds.userEntryId,
      runId: input.runId,
    }),
    {
      ...buildAgentChatLifecycleAssistantEntry({
        entryId: buildAgentChatStoppedTurnAssistantEntryId(input.runId),
        title: agentChatRunSelectionTitle(input.draft),
        body,
        createdAt: input.assistantCreatedAt,
        ...agentChatRunEntrySelection(input.draft),
        runId: input.runId,
      }),
      ...carryAgentChatShownSteerSegments(input.shownBody, input.shownSteerSegments, body),
    },
  ]
}

/**
 * #75 (live register, 11 Oct 2026): a kept turn's answer that a steer cut is
 * sent, cut included, to the server at once (the outbox holds it until it is
 * accepted). The storage dedupe carries the cut onto the server's own copy of
 * the turn, so after a reload the words written before a steer stay above it,
 * as they were live, however the run ended: answered, stopped, failed or
 * parked. A turn no steer cut sends nothing, as before.
 */
type AgentChatKeptTurnSteerCutPort = Partial<Pick<RunAgentChatDesktopProtocolLifecycleInput, "checkpointLocalChatEntries">>

function sendAgentChatKeptTurnSteerCut(input: AgentChatKeptTurnSteerCutPort, entries: readonly StudioChatRunLocalEntry[]): void {
  const cut = entries.filter((entry) => entry.role === "assistant" && entry.steerSegments?.length)
  if (cut.length > 0) input.checkpointLocalChatEntries?.(cut, { persist: true })
}

/**
 * #75, a run this view only WATCHES (reopened while it ran): its answer entry,
 * rewritten in place at the run's end (`settleAgentChatWatchedRunAssistantEntry`),
 * is sent with its cut -- re-checked against the rewritten words, as the store
 * does (`studioChatSlice.ts`) -- so a reload keeps the order it was read in.
 */
export function sendAgentChatSettledAnswerSteerCut(
  send: ((entries: StudioChatRunLocalEntry[]) => void) | undefined,
  previous: StudioChatRunLocalEntry,
  next: StudioChatRunLocalEntry,
): void {
  if (!send || !previous.steerSegments?.length) return
  if (next.body === previous.body) {
    send([next])
    return
  }
  const { steerSegments: _marks, steerSegmentLead: _lead, ...rest } = next
  const carried = carryCodevalancheStudioSteerSegments(previous, next.body)
  if (carried) send([{ ...rest, ...carried }])
}

/** Item 2: the cut of the words a turn showed, still true of the entry rebuilt from them. */
function carryAgentChatShownSteerSegments(
  shownBody: string,
  shownSteerSegments: StudioChatRunLocalEntry["steerSegments"] | undefined,
  body: string,
): Pick<StudioChatRunLocalEntry, "steerSegments" | "steerSegmentLead"> {
  if (!shownSteerSegments?.length) return {}
  return carryCodevalancheStudioSteerSegments({ body: shownBody, steerSegments: shownSteerSegments }, body) ?? {}
}

/** The words a stopped turn showed, with the stop said once under them (a paragraph of its own). */
export function appendAgentChatStoppedTurnSentence(shownBody: string, stopSentence: string): string {
  const shown = shownBody.trim()
  if (!shown) return stopSentence
  return shown.endsWith(stopSentence) ? shown : `${shown}\n\n${stopSentence}`
}

/** The admitted failed run keeps the exact words already shown until its server copy replaces them. */
export function buildAgentChatFailedTurnAssistantEntryId(runId: string): string {
  return `desktop-failed-assistant-${runId}`
}

function buildAgentChatLifecycleFailedEntries(input: {
  draft: StudioChatRunPromptDraft
  entryIds: AgentChatLifecycleEntryIds
  runId: string
  shownBody: string
  /** Item 2: where steered messages cut `shownBody`; the failed turn keeps the cut. */
  shownSteerSegments?: StudioChatRunLocalEntry["steerSegments"]
  assistantCreatedAt: string
}): StudioChatRunLocalEntry[] {
  const user = buildAgentChatLifecycleUserEntry({ draft: input.draft, entryId: input.entryIds.userEntryId, runId: input.runId })
  if (!input.shownBody) return [user]
  return [user, {
    ...buildAgentChatLifecycleAssistantEntry({
      entryId: buildAgentChatFailedTurnAssistantEntryId(input.runId), title: agentChatRunSelectionTitle(input.draft),
      body: input.shownBody, createdAt: input.assistantCreatedAt,
      ...agentChatRunEntrySelection(input.draft), runId: input.runId,
    }),
    ...carryAgentChatShownSteerSegments(input.shownBody, input.shownSteerSegments, input.shownBody),
  }]
}

/**
 * Lot fidelity F-C: the turn of a run that ended while this view followed it,
 * as the person read it (see `buildAgentChatKeptTurnAssistantEntryId`): the
 * prompt and the answer, both bound to the run. `status` is the answer's end --
 * `done` for a finished answer, none for a run waiting for the person's choice.
 * Without words shown there is no answer entry, only the prompt.
 */
function buildAgentChatLifecycleKeptEntries(input: {
  draft: StudioChatRunPromptDraft
  entryIds: AgentChatLifecycleEntryIds
  runId: string
  shownBody: string
  shownSteerSegments?: StudioChatRunLocalEntry["steerSegments"]
  /** What the steer cut was computed on (the streamed words); defaults to `shownBody`. */
  steerSegmentsBody?: string
  assistantCreatedAt: string
  status?: StudioChatRunLocalEntry["status"]
}): StudioChatRunLocalEntry[] {
  const user = buildAgentChatLifecycleUserEntry({ draft: input.draft, entryId: input.entryIds.userEntryId, runId: input.runId })
  const body = input.shownBody.trim()
  if (!body) return [user]
  return [user, {
    ...buildAgentChatLifecycleAssistantEntry({
      entryId: buildAgentChatKeptTurnAssistantEntryId(input.runId), title: agentChatRunSelectionTitle(input.draft),
      body, createdAt: input.assistantCreatedAt,
      ...agentChatRunEntrySelection(input.draft), runId: input.runId, status: input.status,
    }),
    ...carryAgentChatShownSteerSegments(input.steerSegmentsBody ?? body, input.shownSteerSegments, body),
  }]
}

/**
 * Lot fidelity F-C: the turn of a run that ended while this view followed it
 * (finished with its answer, or interrupted) stays on screen as it was read,
 * bound to the run, until the server's copy is read and takes its place
 * (`agentChatSettledRunTranscriptRead.ts` reads the page again, bounded, while
 * it lacks that copy). RETIRED: dropping the turn's copies at the end and
 * relying on one read that could land before the server had written the turn
 * (`runs/[runId]/run/route.ts` persists the transcript after `run.finished`).
 *
 * In order: the streamed entry's steer cut is read off it, the turn's
 * draft-keyed copies (`dropIds`) are removed, and the turn is put back keyed
 * by its run.
 */
export function keepAgentChatDesktopSettledTurn(
  input: Pick<RunAgentChatDesktopProtocolLifecycleInput,
    "dispatchChatActionForConversation" | "getConversationChatState" | "clearCheckpointLocalChatEntries" | "removeTransientLocalChatEntries">
    & AgentChatKeptTurnSteerCutPort,
  turn: {
    runContext: AgentChatDesktopProtocolRunContext
    draft: StudioChatRunPromptDraft
    entryIds: AgentChatLifecycleEntryIds
    runId: string | null | undefined
    /** The turn's draft-keyed copies and its extra cards. */
    dropIds: readonly string[]
    /** The streamed answer, byte for byte as its entry showed it (its steer cut was computed on it). */
    streamedAssistantBody: string
    /** What the kept answer says: never less than what was read. */
    shownBody: string
    assistantCreatedAt: string
    status?: StudioChatRunLocalEntry["status"]
  },
): void {
  const conversationKey = turn.runContext.conversationKey
  const live = input.getConversationChatState(conversationKey)?.localEntries
    ?.find((entry) => entry.id === turn.entryIds.assistantEntryId)
  const streamedSteerSegments = live && live.body === turn.streamedAssistantBody ? live.steerSegments : undefined
  const dropIds = [...new Set(turn.dropIds)]
  if (dropIds.length > 0) {
    input.clearCheckpointLocalChatEntries(dropIds)
    input.removeTransientLocalChatEntries(conversationKey, dropIds)
  }
  const runId = turn.runId?.trim()
  if (!runId) return
  const entries = buildAgentChatLifecycleKeptEntries({
    draft: turn.draft, entryIds: turn.entryIds, runId,
    shownBody: turn.shownBody, shownSteerSegments: streamedSteerSegments, steerSegmentsBody: turn.streamedAssistantBody,
    assistantCreatedAt: turn.assistantCreatedAt, status: turn.status,
  })
  input.dispatchChatActionForConversation(conversationKey, { type: "chat/addLocalEntries", entries })
  sendAgentChatKeptTurnSteerCut(input, entries)
}

export function readAgentChatDraftDisplayBody(draft: Pick<StudioChatRunPromptDraft, "body" | "displayBody">): string {
  return draft.displayBody !== undefined ? draft.displayBody : draft.body
}

function buildAgentChatLifecycleUserEntry(input: {
  draft: StudioChatRunPromptDraft
  entryId: string
  modelId?: string
  runId?: string | null
}): StudioChatRunLocalEntry {
  const attachments = input.draft.attachments
    .filter((attachment) => attachment.status === "ready" && attachment.id)
    .map((attachment) => ({
      id: attachment.id!,
      ...(attachment.batchId ? { batchId: attachment.batchId } : {}),
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      sizeBytes: attachment.sizeBytes,
      kind: attachment.kind,
    }))
  return {
    id: input.entryId,
    role: "user",
    title: "You",
    body: readAgentChatDraftDisplayBody(input.draft),
    createdAt: input.draft.createdAt,
    ...agentChatRunEntrySelection(input.draft, input.modelId),
    runId: input.runId,
    ...(attachments.length > 0 ? { attachments } : {}),
  }
}

function buildAgentChatLifecycleAssistantEntry(input: {
  entryId: string
  title: string
  body: string
  createdAt: string
  modelId?: string
  modelChoice?: CodevalancheAgentDefaultChoice
  runId?: string | null
  assistantTechnicalStatus?: StudioChatRunLocalEntry["assistantTechnicalStatus"]
  status?: StudioChatRunLocalEntry["status"]
}): StudioChatRunLocalEntry {
  return {
    id: input.entryId,
    role: "assistant",
    title: input.title,
    body: input.body,
    createdAt: input.createdAt,
    ...(isCodevalancheAgentDefaultRunChoice(input.modelChoice) ? { modelChoice: structuredClone(input.modelChoice) } : { modelId: input.modelId! }),
    runId: input.runId,
    status: input.status,
    assistantTechnicalStatus: input.assistantTechnicalStatus,
  }
}

// Lot E — E4 (Q103): the turn a person stopped stays as they saw it.
/**
 * Measured on the installed 0.2.7823 (25 Sep 2026, run `run_364bde6bba…`): a
 * Codex turn had shown two interim messages and "9 steps ›" for a minute; the
 * person pressed Stop and the turn became a bare "Canceled 0s" row. The server
 * had the whole turn (it came back, in full, after the next run in the
 * conversation ended); the view had dropped its own copy at the Stop, as it
 * drops a failed turn, and read the server's too early.
 *
 * A stopped turn is not a failed one: the words were shown, and the server
 * keeps them (`_runtimeTranscript.ts`: "the words the model produced before
 * Stop, and the stop itself"). So the view keeps them too -- the prompt and the
 * words as they were shown, with "The run was stopped." under them, bound to
 * the run -- until the server's copy is read and takes their place by run
 * identity (`agentChatSettledRunTranscriptRead.ts` reads it). A turn whose run
 * was never admitted has no run to bind to and nothing on the server to wait
 * for; it ends as before.
 */
export function keepAgentChatDesktopStoppedTurn(
  input: Pick<RunAgentChatDesktopProtocolLifecycleInput, "dispatchChatActionForConversation"> & AgentChatKeptTurnSteerCutPort,
  turn: {
    runContext: AgentChatDesktopProtocolRunContext
    draft: StudioChatRunPromptDraft
    entryIds: AgentChatLifecycleEntryIds
    runId: string | null | undefined
    /** The streamed answer as the conversation showed it (it mirrors the entry byte for byte). */
    streamedAssistantBody: string
    /** Item 2: the streamed entry's steer cut, read before the entry was removed. */
    streamedSteerSegments?: StudioChatRunLocalEntry["steerSegments"]
    assistantCreatedAt: string
  },
): void {
  const runId = turn.runId?.trim()
  if (!runId) return
  const entries = buildAgentChatLifecycleStoppedEntries({
    draft: turn.draft,
    entryIds: turn.entryIds,
    runId,
    shownBody: turn.streamedAssistantBody,
    shownSteerSegments: turn.streamedSteerSegments,
    stopSentence: formatCodevalancheRunStatusCopy("studio.runStatus.runStopped"),
    assistantCreatedAt: turn.assistantCreatedAt,
  })
  input.dispatchChatActionForConversation(turn.runContext.conversationKey, { type: "chat/addLocalEntries", entries })
  sendAgentChatKeptTurnSteerCut(input, entries)
}

export function keepAgentChatDesktopFailedTurn(
  input: Pick<RunAgentChatDesktopProtocolLifecycleInput, "dispatchChatActionForConversation"> & AgentChatKeptTurnSteerCutPort,
  turn: {
    runContext: AgentChatDesktopProtocolRunContext
    draft: StudioChatRunPromptDraft
    entryIds: AgentChatLifecycleEntryIds
    runId: string | null | undefined
    streamedAssistantBody: string
    /** Item 2: the streamed entry's steer cut, read before the entry was removed. */
    streamedSteerSegments?: StudioChatRunLocalEntry["steerSegments"]
    assistantCreatedAt: string
  },
): void {
  const runId = turn.runId?.trim()
  if (!runId) return
  const entries = buildAgentChatLifecycleFailedEntries({ draft: turn.draft, entryIds: turn.entryIds, runId,
    shownBody: turn.streamedAssistantBody, shownSteerSegments: turn.streamedSteerSegments, assistantCreatedAt: turn.assistantCreatedAt })
  input.dispatchChatActionForConversation(turn.runContext.conversationKey, { type: "chat/addLocalEntries", entries })
  sendAgentChatKeptTurnSteerCut(input, entries)
}
