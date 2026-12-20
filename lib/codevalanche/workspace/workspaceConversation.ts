import {
  formatCodevalancheRunStatusCopy,
  formatCodevalancheRunTechnicalStatusCopy,
} from "../../localization/codevalancheRunStatusCopy.ts"
import { buildWorkspaceFileDiff } from "./workspaceCompare.ts"
import { readCodevalancheProjectsActionActivity } from "../../projects/codevalancheProjectsActionPresentation.ts"
import { readWorkspaceSnapshotDetail, readWorkspaceSnapshotIndex } from "./workspaceSnapshots.ts"
import { resolveCodevalancheWorkspaceAgentCoordinationActivityPresentation } from "./workspaceAgentCoordinationRecovery.ts"
import { isCodevalancheWorkspaceAgentReadablePath } from "./workspacePathPolicy.ts"
import {
  hasCanonicalCodevalancheDesktopRunMessageProvenance, // Lot G — G3 (TR-08)
  type CodevalancheWorkspaceRunConversationMessage as CodevalancheWorkspaceConversationMessage,
} from "./workspaceConversationMessages.ts"
import { getWorkspaceConversation, listWorkspaceConversations, normalizeConversationId, DEFAULT_WORKSPACE_CONVERSATION_ID } from "./workspaceConversations.ts"
import type {
  CodevalancheWorkspaceConversationEntry,
  CodevalancheWorkspaceConversationReport,
  CodevalancheWorkspaceFileDiff,
  CodevalancheWorkspaceAgentLoopRun,
  CodevalancheWorkspaceSnapshotDetail,
  CodevalancheWorkspaceSnapshotSummary,
  CodevalancheWorkspacePromptPreset,
  CodevalancheWorkspaceTemplateId,
} from "./workspaceSchemas.ts"
import { resolveTextModelProviderId } from "../../ai/textModelProviderIds.ts"
import { getCodevalancheWorkspace } from "./workspaceStore.ts"
import {
  mapLoopStatus,
  mapReadinessStatus,
  resolvePersistedConversationMessageStatus,
} from "./workspaceConversationEntryStatus.ts"
import {
  formatAgentLoopConversationBody,
  formatAgentLoopPromptBody,
} from "./workspaceConversationAgentLoopFormatting.ts"
import { buildCodevalancheConversationContentProjection } from "./conversationContentProjection.ts"
import { resolveWorkspaceConversationReportEntryWindow } from "./workspaceConversationEntryBound.ts"
import {
  projectConversationMessageAnnotations,
  resolveConversationMessageAnnotationEntryStatus,
} from "./workspaceConversationMessageAnnotations.ts"
import {
  readWorkspaceConversationEntrySources,
  type CodevalancheWorkspaceConversationEntrySources,
  type CodevalancheWorkspaceConversationEntrySpineInput,
} from "./workspaceConversationEntrySources.ts"

export {
  formatAgentLoopConversationBody,
  formatAgentLoopPromptBody,
} from "./workspaceConversationAgentLoopFormatting.ts"

/**
 * What one report cost to produce (lane P1).
 *
 * `entriesIndexed` is the thread's real length, which every request establishes;
 * `entriesAssembled` is how many of them this request actually built. Before
 * lane P1 the two were always equal, and a page paid for the whole thread.
 */
export type CodevalancheWorkspaceConversationReportCost = {
  entriesIndexed: number
  entriesAssembled: number
  snapshotDetailReads: number
  windowStart: number
  windowEnd: number
  /** How the page's older edge was found. See `CodevalancheWorkspaceConversationEntryPageAnchor`. */
  anchor: CodevalancheWorkspaceConversationEntryPageAnchor
}

/**
 * WHERE ONE PAGE ENDS, WHEN THE THREAD MOVES WHILE IT IS BEING READ (lane P1).
 *
 * A page used to be identified by an OFFSET from the newest end: "skip the 120
 * entries I already have". That is only stable while the thread is not moving,
 * and the thread moves for the most ordinary reason there is — a run is
 * streaming into it while the reader scrolls back. Appending at the newest end
 * shifts the offset and the next page OVERLAPS (which the client's merge by id
 * absorbs), but a turn being regenerated or older entries being compacted
 * shifts it the other way and the next page SKIPS entries the reader never saw.
 * A gap is invisible: the transcript simply does not contain those turns.
 *
 * So a page is anchored to an ENTRY, not to a count:
 *
 * - `id` — the reader names the oldest entry it holds and the page is the
 *   entries immediately older than it. Exact, whatever happened at either end.
 * - `timestamp` — the anchor entry is GONE (regenerated, deleted, compacted).
 *   The page ends at the first entry whose `createdAt` is not older than the
 *   anchor's, which can only overlap what the reader already has, never skip
 *   past it. Ties are resolved toward overlap for the same reason.
 * - `offset` — no anchor was sent (the first page of a thread, or a caller that
 *   predates this). The old arithmetic, unchanged.
 */
export type CodevalancheWorkspaceConversationEntryPageAnchor = "id" | "timestamp" | "offset"

export type CodevalancheWorkspaceConversationEntryPageRequest = {
  limit?: number | null
  before?: number | null
  defaultLimit?: number
  /** The oldest entry the reader already holds; the page ends just before it. */
  beforeEntryId?: string | null
  /** That entry's `createdAt`, used when its id is no longer in the thread. */
  beforeEntryCreatedAt?: string | null
}

/**
 * One entry's IDENTITY and its unresolved dependencies, before it is built.
 *
 * The report sorts and counts descriptors, then hydrates only the interval it
 * carries. `relatedId` and `activityKey` are what the entry will ask the
 * snapshot lookup for, declared up front so the lookup can be narrowed to the
 * page before it reads anything from disk.
 */
type ConversationEntryHydrationContext = {
  diffLookup: ConversationDiffLookup
  originTitleById: Map<string, string>
}

type ConversationEntryDescriptor = {
  id: string
  createdAt: string
  relatedId: string | null
  activityKey: string | null
  originConversationId: string | null
  hydrate: (context: ConversationEntryHydrationContext) => CodevalancheWorkspaceConversationEntry
}

type ConversationDiffLookup = {
  byActivityKey: Map<string, CodevalancheWorkspaceFileDiff[]>
  byRelatedId: Map<string, CodevalancheWorkspaceFileDiff[]>
  /** How many snapshot details this lookup actually read from disk. */
  snapshotDetailReads: number
}

export async function buildWorkspaceConversationReport(
  workspaceId: string,
  conversationId?: string | null,
  options: {
    includeReadinessEntry?: boolean
    /**
     * How many of the newest assembled entries to carry. Omitted keeps the bound
     * the transcript has always shipped; `null` asks for the whole history,
     * which is what the workspace export and the accessible history region need.
     */
    entryLimit?: number | null
    /**
     * ONE PAGE, counted from the newest end, hydrated WITHOUT assembling the
     * rest of the thread (lane P1). Wins over `entryLimit`.
     *
     * The report used to build every entry — each one joined against every
     * snapshot detail on disk — and the caller then sliced out the interval it
     * wanted. On the owner's fixture that was 2 060 entries and forty snapshot
     * reads per request, eighteen times over, to show 2 060 entries once.
     *
     * With a page, the entry SPINE is still derived from every source in full
     * (that is where `entryTotal` and the ordering come from, and both have to
     * be the real ones), but only the page's own entries are hydrated: bodies,
     * changed-file joins and snapshot diffs. The snapshot lookup is filtered to
     * the page's related ids, which is what makes the read smaller rather than
     * merely later.
     */
    entryPage?: CodevalancheWorkspaceConversationEntryPageRequest
    /** Lane P1's per-request cost, for the measurement harness and its tests. */
    onCost?: (cost: CodevalancheWorkspaceConversationReportCost) => void
    /**
     * Where the entry spine comes from. Omitted, it is read and built here, as
     * it always was; the page route hands in the spine it keeps per exact
     * source version (`workspaceConversationEntrySpineMemo.ts`).
     */
    readEntrySpine?: (input: CodevalancheWorkspaceConversationEntrySpineInput) => Promise<CodevalancheWorkspaceConversationEntrySpine>
  } = {},
): Promise<CodevalancheWorkspaceConversationReport> {
  const workspace = await getCodevalancheWorkspace(workspaceId)
  const selectedConversationId = normalizeConversationId(conversationId)
  const includeReadinessEntry = options.includeReadinessEntry ?? true
  // The conversation's own recorded model rides on the report so the composer
  // opens on it rather than on the workspace-wide preference. Best-effort: a
  // registry hiccup must not take the whole report down.
  const conversationRecord = await getWorkspaceConversation({
    workspaceId: workspace.id,
    conversationId: selectedConversationId,
  }).catch(() => null)
  const spineInput = { workspace, conversationId: selectedConversationId, includeReadinessEntry }
  const spine = options.readEntrySpine
    ? await options.readEntrySpine(spineInput)
    : buildWorkspaceConversationEntrySpine({ ...spineInput, sources: await readWorkspaceConversationEntrySources(spineInput) })
  return renderWorkspaceConversationReportPage({ workspace, selectedConversationId, conversationRecord, spine, options })
}

/**
 * A thread's SPINE: every entry's identity in transcript order, each with the
 * closure that hydrates it. A pure function of its sources, so a spine built
 * from one exact version of every source stays the spine of that version for
 * as long as it is kept; `shared` says it is kept between requests.
 */
export type CodevalancheWorkspaceConversationEntrySpine = {
  readonly descriptors: readonly ConversationEntryDescriptor[]
  readonly readinessStatus: CodevalancheWorkspaceConversationReport["readinessStatus"] | null
  readonly shared: boolean
}

export function buildWorkspaceConversationEntrySpine(input: CodevalancheWorkspaceConversationEntrySpineInput & {
  sources: CodevalancheWorkspaceConversationEntrySources
  shared?: boolean
}): CodevalancheWorkspaceConversationEntrySpine {
  const { workspace, sources: { activity, agentLoops, assistantHistory, readiness, persistedMessages } } = input
  const selectedConversationId = input.conversationId
  const isDefaultConversation = selectedConversationId === DEFAULT_WORKSPACE_CONVERSATION_ID

  const readinessEntry: CodevalancheWorkspaceConversationEntry | null = readiness ? {
    id: `readiness:${readiness.generatedAt}`,
    kind: "artifact",
    title: "Current delivery readiness",
    body: `${readiness.overallStatus.toUpperCase()}: ${readiness.blockingCount} blockers, ${readiness.warningCount} warnings.`,
    status: mapReadinessStatus(readiness.overallStatus),
    changedPaths: [],
    changedFiles: [],
    changedFileDiffs: [],
    coordinationFileDiffs: [],
    relatedId: null,
    createdAt: readiness.generatedAt,
  } : null

  const contentProjection = buildCodevalancheConversationContentProjection({
    tenantId: workspace.tenantId,
    workspaceId: workspace.id,
    conversationId: selectedConversationId,
    persistedMessages,
    assistantTurns: assistantHistory.turns,
    agentLoopRuns: agentLoops.runs,
    canonicalEvidence: input.sources.canonicalEvidence,
  })
  const visiblePersistedMessages = dedupePersistedConversationMessages([
    ...contentProjection.visiblePersistedMessages,
  ])
  const selectedAgentRuns = [...contentProjection.visibleAgentLoopRuns]
  const selectedRunIds = new Set(selectedAgentRuns.map((run) => run.id))
  const persistedAssistantRunIds = new Set(
    visiblePersistedMessages
      .filter((message) => message.role === "assistant")
      .map((message) => message.runId)
      .filter((runId): runId is string => Boolean(runId)),
  )
  const fileChangesByTurnId = new Map<string, CodevalancheWorkspaceConversationEntry["changedFiles"]>()
  for (const entry of activity.entries) {
    const relatedLoopId = entry.turnId || extractAgentLoopIdFromActivitySummary(entry.summary)
    if (!relatedLoopId) continue
    const current = fileChangesByTurnId.get(relatedLoopId) || []
    fileChangesByTurnId.set(relatedLoopId, [...current, ...filterVisibleFileChanges(entry.fileChanges)])
  }
  const visibleActivityEntries = activity.entries.filter((entry) => {
    const action = readCodevalancheProjectsActionActivity(entry)
    if (action) return action.coordinatorConversationId === selectedConversationId
    return isVisibleConversationActivity(entry) && isVisibleActivityForConversation({
      entry,
      isDefaultConversation,
      selectedRunIds,
    }) && !isAgentLoopActivityReceipt(entry, selectedRunIds)
  })
  const visibleAssistantTurns = contentProjection.visibleAssistantTurns
    .filter((turn) => !persistedAssistantRunIds.has(turn.id))
  // Persisted messages survive reload but the live run entries that carried
  // their change evidence are deduped out below; re-derive changed paths/diffs
  // by joining the persisted runId so the changed-files card survives refresh.
  const agentRunById = new Map(selectedAgentRuns.map((run) => [run.id, run]))
  // A forked message intentionally points to a run from its source conversation,
  // which cannot appear in the selected conversation's display map. Keep the
  // complete server history available for provenance verification only.
  const recordedAgentRunById = new Map(agentLoops.runs.map((run) => [run.id, run]))

  const descriptors: ConversationEntryDescriptor[] = [
    ...visiblePersistedMessages.map((message): ConversationEntryDescriptor => {
      // MINTED ONCE PER ENTRY. The descriptor the page window sorts and counts
      // and the entry it later hydrates must be the same entry; two spellings
      // of the same id is exactly how a page would come to disagree with the
      // spine it was cut from.
      const id = `message:${message.id}`
      return {
      id,
      createdAt: message.createdAt,
      // What this entry will need from the snapshot lookup once it is hydrated.
      // Declared here so the lookup can be filtered to the page BEFORE it reads
      // any snapshot detail from disk.
      relatedId: message.role === "user" ? null : message.runId,
      activityKey: null,
      originConversationId: message.originConversationId,
      hydrate: ({ diffLookup, originTitleById }): CodevalancheWorkspaceConversationEntry => {
        const runId = message.role === "user" ? null : message.runId
        const run = runId ? agentRunById.get(runId) : undefined
        const originRun = runId ? recordedAgentRunById.get(runId) : undefined
        const changedFiles = runId ? fileChangesByTurnId.get(runId) || [] : []
        const changedFileDiffs = runId ? diffLookup.byRelatedId.get(runId) || [] : []
        const changedPaths = run ? filterVisiblePaths(run.changedPaths)
          : changedFiles.length > 0 ? filterVisiblePaths(changedFiles.map((change) => change.path))
          : filterVisiblePaths(changedFileDiffs.map((diff) => diff.path))
        return {
          id,
          kind: message.role === "user" ? "user" : "agent",
          title: message.title,
          body: message.body,
          status: resolveConversationMessageAnnotationEntryStatus(
            resolvePersistedConversationMessageStatus(run, message.runStatus, message.runId), message),
          hasRuntimeGeneratedNormalSuccessReceipt: message.hasRuntimeGeneratedNormalSuccessReceipt,
          changedPaths,
          changedFiles,
          changedFileDiffs,
          coordinationFileDiffs: [],
          relatedId: message.runId,
          origin: {
            taskId: message.originConversationId || selectedConversationId,
            providerId: resolveCodevalancheConversationOriginProviderId({
              message,
              run: originRun,
              selectedConversationId,
            }),
            ...(message.originConversationId && originTitleById.has(message.originConversationId)
              ? { taskTitle: originTitleById.get(message.originConversationId) }
              : {}),
          },
          createdAt: message.createdAt,
          ...(message.attachments?.length ? { attachments: message.attachments } : {}),
          // #86/#90/#75/#62: the row's label, steer cut and origin reach every reader of the report.
          ...projectConversationMessageAnnotations(message),
        }
      },
      }
    }),
    ...visibleActivityEntries.map((entry): ConversationEntryDescriptor => {
      const id = `activity:${entry.id}`
      return {
      id,
      createdAt: entry.createdAt,
      relatedId: entry.turnId || extractAgentLoopIdFromActivitySummary(entry.summary),
      activityKey: buildSnapshotMatchKey(entry),
      originConversationId: null,
      hydrate: ({ diffLookup }): CodevalancheWorkspaceConversationEntry => {
        const projectsAction = readCodevalancheProjectsActionActivity(entry)
        const changedFiles = filterVisibleFileChanges(entry.fileChanges)
        const coordinationPresentation = resolveCodevalancheWorkspaceAgentCoordinationActivityPresentation(entry)
        const coordinationChangedPaths = filterVisiblePaths(coordinationPresentation?.relevantPaths || [])
        const coordinationFileDiffs = filterVisibleCoordinationFileDiffs(
          entry.metadata?.coordination?.changedFileDiffs || [],
        )
        const changedPaths = changedFiles.length > 0
          ? changedFiles.map((change) => change.path)
          : coordinationChangedPaths
        return {
          id,
          kind: entry.actor === "assistant" ? "agent" : entry.actor === "user" ? "user" : "system",
          title: formatActivityTitle(entry),
          body: entry.summary,
          status: "neutral",
          changedPaths,
          changedFiles,
          changedFileDiffs: diffLookup.byActivityKey.get(buildSnapshotMatchKey(entry)) || [],
          coordinationFileDiffs,
          relatedId: entry.turnId,
          createdAt: entry.createdAt,
          ...(projectsAction ? { projectsAction } : {}),
        }
      },
      }
    }),
    ...visibleAssistantTurns.flatMap((turn): ConversationEntryDescriptor[] => [
      {
        id: `assistant-prompt:${turn.id}`,
        createdAt: turn.createdAt,
        relatedId: turn.id,
        activityKey: null,
        originConversationId: null,
        hydrate: (): CodevalancheWorkspaceConversationEntry => ({
          id: `assistant-prompt:${turn.id}`,
          kind: "user",
          title: "Prompt",
          body: turn.prompt,
          status: "neutral",
          changedPaths: [],
          changedFiles: [],
          changedFileDiffs: [],
          coordinationFileDiffs: [],
          relatedId: turn.id,
          createdAt: turn.createdAt,
        }),
      },
      {
        id: `assistant:${turn.id}`,
        createdAt: turn.createdAt,
        relatedId: turn.id,
        activityKey: null,
        originConversationId: null,
        hydrate: ({ diffLookup }) => ({
          id: `assistant:${turn.id}`,
          kind: "agent",
          title: turn.fallbackUsed ? "Assistant fallback turn" : "Assistant turn",
          body: normalizeCodevalancheWorkspaceAssistantConversationBody(turn.summary),
          status: turn.fallbackUsed ? "warning" : "success",
          changedPaths: turn.changedPaths,
          changedFiles: turn.fileChanges,
          changedFileDiffs: diffLookup.byRelatedId.get(turn.id) || [],
          coordinationFileDiffs: [],
          relatedId: turn.id,
          createdAt: turn.createdAt,
        }),
      },
    ]),
    ...selectedAgentRuns
      .filter((run) => !persistedAssistantRunIds.has(run.id))
      .flatMap((run): ConversationEntryDescriptor[] => [
        {
          id: `agent-loop-prompt:${run.id}`,
          createdAt: run.startedAt,
          relatedId: run.id,
          activityKey: null,
          originConversationId: null,
          hydrate: () => ({
            id: `agent-loop-prompt:${run.id}`,
            kind: "user",
            title: "Prompt",
            body: formatAgentLoopPromptBody(run),
            status: "neutral",
            changedPaths: [],
            changedFiles: [],
            changedFileDiffs: [],
            coordinationFileDiffs: [],
            relatedId: run.id,
            createdAt: run.startedAt,
          }),
        },
        {
          id: `agent-loop:${run.id}`,
          createdAt: run.completedAt,
          relatedId: run.id,
          activityKey: null,
          originConversationId: null,
          hydrate: ({ diffLookup }) => ({
            id: `agent-loop:${run.id}`,
            kind: "agent",
            title: run.fallbackUsed ? "Audited agent loop fallback" : "Audited agent loop",
            body: formatAgentLoopConversationBody(run),
            status: mapLoopStatus(run.status, run.claimVerdict?.verdict),
            changedPaths: run.changedPaths,
            changedFiles: fileChangesByTurnId.get(run.id) || [],
            changedFileDiffs: diffLookup.byRelatedId.get(run.id) || [],
            coordinationFileDiffs: [],
            relatedId: run.id,
            createdAt: run.completedAt,
          }),
        },
      ]),
    ...(readinessEntry ? [{
      id: readinessEntry.id,
      createdAt: readinessEntry.createdAt,
      relatedId: null,
      activityKey: null,
      originConversationId: null,
      hydrate: () => readinessEntry,
    } satisfies ConversationEntryDescriptor] : []),
  ].sort((left, right) => left.createdAt.localeCompare(right.createdAt))
  // Frozen whole: a kept spine is handed to every page of its version.
  for (const descriptor of descriptors) Object.freeze(descriptor)
  return Object.freeze({ descriptors: Object.freeze(descriptors), readinessStatus: readiness?.overallStatus ?? null, shared: input.shared === true })
}

async function renderWorkspaceConversationReportPage(input: {
  workspace: CodevalancheWorkspaceConversationEntrySpineInput["workspace"]
  selectedConversationId: string
  conversationRecord: Awaited<ReturnType<typeof getWorkspaceConversation>> | null
  spine: CodevalancheWorkspaceConversationEntrySpine
  options: NonNullable<Parameters<typeof buildWorkspaceConversationReport>[2]>
}): Promise<CodevalancheWorkspaceConversationReport> {
  const { workspace, selectedConversationId, conversationRecord, spine, options } = input
  const { descriptors } = spine

  // THE SPINE IS COMPLETE; THE TRANSCRIPT IS NOT YET BUILT.
  //
  // `entryTotal` and the ordering come from every source in full — a thread's
  // real length cannot be guessed from a page — but only the interval this
  // report answers is hydrated, and the snapshot lookup below is filtered to
  // the related ids that interval actually names. That is the difference
  // between reading forty snapshot details per page and reading the two the
  // page's own entries need.
  const entryTotal = descriptors.length
  const anchor = resolveConversationEntryPageAnchor(descriptors, options.entryPage)
  const window = resolveWorkspaceConversationReportEntryWindow(entryTotal, {
    entryLimit: options.entryLimit,
    entryPage: options.entryPage
      ? { ...options.entryPage, before: anchor.before ?? options.entryPage.before }
      : undefined,
  })
  const carried = descriptors.slice(window.start, window.end)
  const relatedIds = new Set<string>()
  const activityKeys = new Set<string>()
  const originConversationIds = new Set<string>()
  for (const descriptor of carried) {
    if (descriptor.relatedId) relatedIds.add(descriptor.relatedId)
    if (descriptor.activityKey) activityKeys.add(descriptor.activityKey)
    if (
      descriptor.originConversationId
      && descriptor.originConversationId !== selectedConversationId
    ) {
      originConversationIds.add(descriptor.originConversationId)
    }
  }
  const diffLookup = await buildConversationDiffLookup({
    workspaceId: workspace.id,
    workspaceRoot: workspace.rootDir,
    relatedIds,
    activityKeys,
  })
  // A forked message names the conversation it was copied from by id. The
  // title is what the user knows it by -- measured on 0.2.6481, 2026-09-04,
  // every copied row read "From task cwc_example-…". Looked up only when a
  // message actually points elsewhere, and best-effort: a registry hiccup
  // costs the label, never the transcript.
  const originTitleById = new Map<string, string>()
  if (originConversationIds.size > 0) {
    const knownConversations = await listWorkspaceConversations({ workspaceId: workspace.id, archived: "include" }).catch(() => [])
    for (const known of knownConversations) {
      if (originConversationIds.has(known.id) && known.title.trim()) originTitleById.set(known.id, known.title.trim())
    }
  }
  const hydrated = carried.map((descriptor) => descriptor.hydrate({ diffLookup, originTitleById }))
  // A shared spine outlives this request and its sources are frozen: what
  // leaves is a copy, so no caller can change what the next page is cut from.
  const entries = spine.shared ? structuredClone(hydrated) : hydrated
  options.onCost?.({
    entriesIndexed: entryTotal,
    entriesAssembled: entries.length,
    snapshotDetailReads: diffLookup.snapshotDetailReads,
    windowStart: window.start,
    windowEnd: window.end,
    anchor: anchor.kind,
  })

  return {
    workspaceId: workspace.id,
    workspaceName: workspace.name,
    templateId: workspace.templateId,
    readinessStatus: spine.readinessStatus ?? "warn",
    entries,
    entryTotal,
    entryLimit: window.entryLimit,
    entriesTruncated: window.truncated,
    promptPresets: buildWorkspacePromptPresets(workspace.templateId),
    generatedAt: new Date().toISOString(),
    modelId: conversationRecord?.modelId ?? null,
    ...(conversationRecord?.modelPreference !== undefined ? { modelPreference: conversationRecord.modelPreference } : {}),
    reasoningEffort: conversationRecord?.reasoningEffort ?? null,
    permissionMode: conversationRecord?.permissionMode ?? null,
    projectlessTask: conversationRecord?.projectlessTaskBinding != null,
  }
}

/**
 * Turns an entry anchor into the `before` count the window arithmetic takes, so
 * there is still exactly one place that decides which interval a page is.
 */
function resolveConversationEntryPageAnchor(
  descriptors: readonly { id: string; createdAt: string }[],
  request: CodevalancheWorkspaceConversationEntryPageRequest | undefined,
): { kind: CodevalancheWorkspaceConversationEntryPageAnchor; before: number | null } {
  if (!request?.beforeEntryId && !request?.beforeEntryCreatedAt) {
    return { kind: "offset", before: null }
  }
  const entryTotal = descriptors.length
  if (request.beforeEntryId) {
    const index = descriptors.findIndex((descriptor) => descriptor.id === request.beforeEntryId)
    if (index >= 0) return { kind: "id", before: entryTotal - index }
  }
  const createdAt = request.beforeEntryCreatedAt
  if (!createdAt) {
    // The anchor is gone and the reader sent no timestamp to fall back on. The
    // offset is the only thing left; it can skip, so the answer says `offset`
    // and the caller can see that this page is not anchored.
    return { kind: "offset", before: null }
  }
  // The first entry that is NOT older than the anchor. Overlapping what the
  // reader already holds is harmless -- the merge is by id -- while ending one
  // entry later would drop a turn silently.
  let index = descriptors.findIndex((descriptor) => descriptor.createdAt >= createdAt)
  if (index < 0) index = entryTotal
  return { kind: "timestamp", before: entryTotal - index }
}

function resolveCodevalancheConversationOriginProviderId(input: {
  message: CodevalancheWorkspaceConversationMessage
  run: CodevalancheWorkspaceAgentLoopRun | undefined
  selectedConversationId: string
}): string | null {
  const sourceConversationId = input.message.originConversationId || input.selectedConversationId
  const run = input.run
  if (!run || run.conversationId !== sourceConversationId) return null

  if (!input.message.originConversationId) {
    const provenance = input.message.runtimeProvenance
    if (
      !provenance ||
      provenance.kind !== "codevalanche_desktop_agent_run" ||
      provenance.runId !== input.message.runId ||
      provenance.runId !== run.id ||
      provenance.role !== input.message.role
    ) {
      return null
    }
  }

  // `modelId` is request/presentation metadata. Provider provenance is emitted
  // only from Codevalanche's persisted execution record, never from message bytes.
  return resolveCodevalancheConversationOriginProviderIdFromModelId(
    run.modelRouting?.executedModelId || run.modelId,
  )
}

function resolveCodevalancheConversationOriginProviderIdFromModelId(modelId: string): string | null {
  if (!modelId.trim()) return null
  try {
    return resolveTextModelProviderId(modelId)
  } catch {
    // An unknown historical model must not become a guessed provider label.
    return null
  }
}

function dedupePersistedConversationMessages(
  messages: CodevalancheWorkspaceConversationMessage[],
): CodevalancheWorkspaceConversationMessage[] {
  // First collapse retries/acknowledgements by immutable message id. Legacy
  // ledgers can contain one pre-run copy (runId=null) and one accepted copy
  // (runId set) with the same id because the old ledger keyed by run identity.
  const preferredByMessageId = new Map<string, CodevalancheWorkspaceConversationMessage>()

  for (const message of messages) {
    const dedupeKey = `${normalizeConversationId(message.conversationId)}:${message.id}:${message.role}`
    const previous = preferredByMessageId.get(dedupeKey)
    if (!previous) {
      preferredByMessageId.set(dedupeKey, message)
      continue
    }

    preferredByMessageId.set(dedupeKey, pickPreferredConversationMessage(previous, message))
  }

  // Then collapse older mirror ids that represent the same accepted run role.
  const preferredByRunRole = new Map<string, CodevalancheWorkspaceConversationMessage>()
  const messagesWithoutRun: CodevalancheWorkspaceConversationMessage[] = []
  for (const message of preferredByMessageId.values()) {
    if (!message.runId) {
      messagesWithoutRun.push(message)
      continue
    }
    const runRoleKey = `${normalizeConversationId(message.conversationId)}:${message.runId}:${message.role}`
    const previous = preferredByRunRole.get(runRoleKey)
    preferredByRunRole.set(
      runRoleKey,
      previous ? pickPreferredConversationMessage(previous, message) : message,
    )
  }

  return [...messagesWithoutRun, ...preferredByRunRole.values()]
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
}

function pickPreferredConversationMessage(
  left: CodevalancheWorkspaceConversationMessage,
  right: CodevalancheWorkspaceConversationMessage,
): CodevalancheWorkspaceConversationMessage {
  const leftHasRun = Boolean(left.runId)
  const rightHasRun = Boolean(right.runId)
  if (leftHasRun !== rightHasRun) return rightHasRun ? right : left

  // Lot G — G3 (TR-08): the server's own copy of a run's turn
  // (`desktop-run-<role>:<runId>` with run provenance) carries the changed-files
  // list and the truth receipts. Storage keeps it over any other copy of the
  // same run and role (`dedupeWorkspaceConversationMessagesForStorage`); a
  // ledger last written before that rule holds both, and is read the same way.
  const leftCanonical = hasCanonicalCodevalancheDesktopRunMessageProvenance(left)
  const rightCanonical = hasCanonicalCodevalancheDesktopRunMessageProvenance(right)
  if (leftCanonical !== rightCanonical) return leftCanonical ? left : right

  const leftHasRunStatus = Boolean(left.runStatus)
  const rightHasRunStatus = Boolean(right.runStatus)
  if (leftHasRunStatus !== rightHasRunStatus) return rightHasRunStatus ? right : left

  const leftIsRunMirror = left.id.startsWith("desktop-run-")
  const rightIsRunMirror = right.id.startsWith("desktop-run-")
  if (leftIsRunMirror !== rightIsRunMirror) {
    return leftIsRunMirror ? right : left
  }

  if (left.body.length !== right.body.length) {
    return left.body.length > right.body.length ? left : right
  }

  return left.createdAt >= right.createdAt ? left : right
}

export function buildWorkspacePromptPresets(
  _templateId: CodevalancheWorkspaceTemplateId,
): CodevalancheWorkspacePromptPreset[] {
  return [
    {
      id: "implement-core",
      label: "Implement core",
      intent: "generate",
      prompt: [
        "Implement the core product behavior for this codebase.",
        "Choose the stack and file layout that fit the request, then add focused tests or executable verification.",
      ].join("\n"),
    },
    {
      id: "add-verification",
      label: "Add verification",
      intent: "validate",
      prompt: [
        "Add or improve real verification for the current codebase.",
        "Use the project's existing test/build tools when present; otherwise add the smallest appropriate check for this stack.",
      ].join("\n"),
    },
    {
      id: "tighten-handoff",
      label: "Tighten handoff",
      intent: "handoff",
      prompt: [
        "Improve this codebase for developer handoff.",
        "Clarify README usage, scripts, config, and test instructions without changing unrelated behavior.",
      ].join("\n"),
    },
  ]
}

function formatActivityTitle(entry: { source: string; actor: string; summary: string }) {
  const coordinationPresentation = resolveCodevalancheWorkspaceAgentCoordinationActivityPresentation(entry)
  if (coordinationPresentation) return coordinationPresentation.title

  switch (entry.source) {
    case "workspace_create":
      return "Project created"
    case "file_save":
      return "File edited"
    case "assistant_turn":
      return "Assistant wrote files"
    case "ai_usage":
      return "AI usage recorded"
    case "agent_tool":
      return "Agent tool wrote files"
    case "snapshot_restore":
      return "Snapshot restored"
    default:
      return entry.source
  }
}

function isVisibleConversationActivity(entry: { source: string }) {
  return entry.source !== "ai_usage" && entry.source !== "agent_tool"
}

function isVisibleActivityForConversation(input: {
  entry: { turnId?: string | null }
  isDefaultConversation: boolean
  selectedRunIds: Set<string>
}) {
  if (input.entry.turnId) {
    return input.selectedRunIds.has(input.entry.turnId)
  }
  return input.isDefaultConversation
}

function extractAgentLoopIdFromActivitySummary(summary: string) {
  const match = summary.match(/\bAgent loop\s+([a-z0-9_-]+)\s+(?:completed|wrote)\b/i)
  return match?.[1] || null
}

function isAgentLoopActivityReceipt(
  entry: { summary: string; turnId?: string | null },
  selectedRunIds: Set<string>,
) {
  const relatedLoopId = entry.turnId || extractAgentLoopIdFromActivitySummary(entry.summary)
  return Boolean(relatedLoopId && (selectedRunIds.has(relatedLoopId) || isAgentLoopActivitySummary(entry.summary)))
}

function isAgentLoopActivitySummary(summary: string) {
  return /\bAgent loop\s+[a-z0-9_-]+\s+(?:completed|wrote)\b/i.test(summary)
}

async function buildConversationDiffLookup(input: {
  workspaceId: string
  workspaceRoot: string
  relatedIds: Set<string>
  activityKeys: Set<string>
}): Promise<ConversationDiffLookup> {
  const byActivityKey = new Map<string, CodevalancheWorkspaceFileDiff[]>()
  const byRelatedId = new Map<string, CodevalancheWorkspaceFileDiff[]>()
  const relatedIds = input.relatedIds
  const activityKeys = input.activityKeys
  // NOTHING TO LOOK UP MEANS NOTHING TO READ.
  //
  // The filters are now derived from the entries this report actually carries,
  // so an empty pair means no carried entry can consume a diff -- and the
  // snapshot index and every snapshot detail stay on disk. Before lane P1 an
  // empty pair meant "unfiltered" and read all of them, which would have turned
  // a page of plain messages into the most expensive page of the thread.
  if (relatedIds.size === 0 && activityKeys.size === 0) {
    return { byActivityKey, byRelatedId, snapshotDetailReads: 0 }
  }
  const latestContentByPath = new Map<string, string | null>()
  const snapshotIndex = await readWorkspaceSnapshotIndex(input)
  const snapshotsToRead = selectConversationDiffSnapshotSummaries({
    snapshots: snapshotIndex.snapshots,
    relatedIds,
    activityKeys,
  })
  const hasFilters = Boolean(relatedIds.size || activityKeys.size)
  const relevantSnapshotIds = new Set(
    snapshotsToRead
      .filter((snapshot) => snapshotMatchesConversationDiffFilter({
        snapshot,
        relatedIds,
        activityKeys,
        hasFilters,
      }))
      .map((snapshot) => snapshot.id),
  )
  const snapshotDetails = await Promise.all(snapshotsToRead.map(async (snapshot) => {
    try {
      return await readWorkspaceSnapshotDetail({
        workspaceId: input.workspaceId,
        workspaceRoot: input.workspaceRoot,
        snapshotId: snapshot.id,
      })
    } catch {
      return null
    }
  }))

  for (const detail of snapshotDetails) {
    if (!detail) continue

    const diffs = buildSnapshotDiffs(detail, latestContentByPath)
    if (!relevantSnapshotIds.has(detail.id)) continue
    if (diffs.length === 0) continue

    byActivityKey.set(buildSnapshotMatchKey(detail), diffs)

    const relatedId = detail.turnId || extractAgentLoopIdFromActivitySummary(detail.summary)
    if (relatedId) {
      byRelatedId.set(relatedId, [...(byRelatedId.get(relatedId) || []), ...diffs])
    }
  }

  return { byActivityKey, byRelatedId, snapshotDetailReads: snapshotsToRead.length }
}

export function selectConversationDiffSnapshotSummaries(input: {
  snapshots: CodevalancheWorkspaceSnapshotSummary[]
  relatedIds: Set<string>
  activityKeys: Set<string>
}) {
  const hasFilters = Boolean(input.relatedIds.size || input.activityKeys.size)
  if (!hasFilters) return input.snapshots

  const relevantSnapshots = input.snapshots.filter((snapshot) =>
    snapshotMatchesConversationDiffFilter({
      snapshot,
      relatedIds: input.relatedIds,
      activityKeys: input.activityKeys,
      hasFilters,
    }),
  )
  if (relevantSnapshots.length === 0) return []

  const latestRelevantCreatedAt = relevantSnapshots
    .map((snapshot) => snapshot.createdAt)
    .sort()
    .at(-1)
  const relevantSnapshotIds = new Set(relevantSnapshots.map((snapshot) => snapshot.id))
  const relevantPaths = new Set(
    relevantSnapshots.flatMap((snapshot) => snapshot.changedPaths).filter(isVisibleProjectPath),
  )

  return input.snapshots.filter((snapshot) => {
    if (relevantSnapshotIds.has(snapshot.id)) return true
    if (!latestRelevantCreatedAt || snapshot.createdAt > latestRelevantCreatedAt) return false
    return snapshot.changedPaths.some((changedPath) => relevantPaths.has(changedPath))
  })
}

function snapshotMatchesConversationDiffFilter(input: {
  snapshot: CodevalancheWorkspaceSnapshotSummary
  relatedIds: Set<string>
  activityKeys: Set<string>
  hasFilters: boolean
}) {
  if (!input.hasFilters) return true
  const relatedId = input.snapshot.turnId || extractAgentLoopIdFromActivitySummary(input.snapshot.summary)
  if (relatedId && input.relatedIds.has(relatedId)) return true
  return input.activityKeys.has(buildSnapshotMatchKey(input.snapshot))
}

function buildSnapshotDiffs(
  detail: CodevalancheWorkspaceSnapshotDetail,
  latestContentByPath: Map<string, string | null>,
) {
  const diffs: CodevalancheWorkspaceFileDiff[] = []

  for (const file of detail.files) {
    if (!isVisibleProjectPath(file.path)) {
      continue
    }

    const beforeContent = latestContentByPath.has(file.path)
      ? latestContentByPath.get(file.path) ?? null
      : null
    diffs.push(buildWorkspaceFileDiff({
      path: file.path,
      beforeContent,
      afterContent: file.content,
    }))
    latestContentByPath.set(file.path, file.content)
  }

  return diffs
}

function buildSnapshotMatchKey(input: {
  source: string
  summary: string
  createdAt: string
}) {
  return `${input.source}:${input.createdAt}:${input.summary}`
}

function filterVisibleFileChanges(
  fileChanges: CodevalancheWorkspaceConversationEntry["changedFiles"],
) {
  return fileChanges.filter((change) => isVisibleProjectPath(change.path))
}

function normalizeCodevalancheWorkspaceAssistantConversationBody(body: string): string {
  if (!isTechnicalCodevalancheWorkspaceAssistantConversationBody(body)) return body
  const changedFiles = extractCodevalancheWorkspaceAssistantConversationBodyField(body, "Changed files")
  const status = formatCodevalancheWorkspaceAssistantTechnicalStatus(
    readCodevalancheWorkspaceAssistantTechnicalStatus(body),
  )
  return [
    formatCodevalancheRunStatusCopy("studio.runStatus.workedOnRequest"),
    changedFiles
      ? formatCodevalancheRunStatusCopy("studio.runStatus.filesTouched", { files: changedFiles })
      : "",
    status,
  ].filter(Boolean).join("\n")
}

function readCodevalancheWorkspaceAssistantTechnicalStatus(body: string): "applied" | "rejected" | "failed" | null {
  const status = extractCodevalancheWorkspaceAssistantConversationBodyField(body, "Status")?.toLowerCase()
  if (status === "applied" || status === "rejected" || status === "failed") return status
  return null
}

function formatCodevalancheWorkspaceAssistantTechnicalStatus(
  status: ReturnType<typeof readCodevalancheWorkspaceAssistantTechnicalStatus>,
): string {
  return formatCodevalancheRunTechnicalStatusCopy(status)
}

function isTechnicalCodevalancheWorkspaceAssistantConversationBody(body: string): boolean {
  return [
    "Run:",
    "Evidence captured:",
    "Tool output:",
    "Tool exited:",
    "Tool resolved:",
    "Recent agent events:",
    "generated a workspace diff",
  ].some((needle) => body.includes(needle))
}

function extractCodevalancheWorkspaceAssistantConversationBodyField(body: string, label: string): string | null {
  const escapedLabel = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  const match = new RegExp(`^${escapedLabel}:\\s*(.+)$`, "m").exec(body)
  return match?.[1]?.trim().replace(/\.$/, "") || null
}

function filterVisiblePaths(paths: string[]) {
  return [...new Set(paths.filter(isVisibleProjectPath))]
}

function filterVisibleCoordinationFileDiffs(
  fileDiffs: CodevalancheWorkspaceConversationEntry["coordinationFileDiffs"],
) {
  return fileDiffs.filter((fileDiff) => isVisibleProjectPath(fileDiff.path))
}

function isVisibleProjectPath(filePath: string) {
  return isCodevalancheWorkspaceAgentReadablePath(filePath)
}
