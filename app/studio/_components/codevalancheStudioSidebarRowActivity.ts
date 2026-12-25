import type { CodevalancheRunningWorkItem } from "../../../lib/agent/codevalancheAgentRunningWork.ts"
import type { StudioConversationTransientState as CodevalancheStudioSidebarTransientState } from "./containers/studioConversationProjectionState.ts"

/**
 * "Is this conversation working right now?" for a SIDEBAR ROW (owner report
 * 14, 7 Oct 2026).
 *
 * The defect: a run streamed for 25 minutes while its row showed "10m" and no
 * running mark. The row read only the shell's transient map, and the only
 * writer of "running" into that map is the submit lifecycle
 * (`agentChatDesktopProtocolRunLifecycle.ts`, where a run is SENT). A run this
 * view merely watches -- one the queue claimed after a queued/steer message
 * (`agentChatQueueSettlement.ts` restoreClaimedQueueRun), one re-entered after
 * a conversation switch or a reload -- never wrote it, while the previous
 * run's outcome had already written "completed"/"idle". The composer, which
 * reads the durable projection (`agentChatRunActivity.ts`), kept saying
 * "Receiving response"; the row and the composer disagreed.
 *
 * The durable answer for EVERY conversation is the running-work snapshot the
 * background notice already polls (`useCodevalancheRunningWork.ts`). The row
 * now reads it beside the transient map: a live run there is a running row,
 * whoever started it. Pure, so the rule is testable without React.
 */

export type { CodevalancheStudioSidebarTransientState }

export function codevalancheStudioSidebarLiveRunKey(workspaceId: string, conversationId: string): string {
  return `${workspaceId}\u0000${conversationId}`
}

/**
 * The live conversation runs as ONE stable string, so a subscriber stores a
 * primitive and re-renders only when the SET changes -- not on every poll
 * answer, whose clock fields move each time.
 *
 * A row parked on an approval or a question is not "working": the transient
 * map draws it as awaiting, and the submit lifecycle reports it idle. A
 * `stale` row (no event for ten minutes and no worker lease) is never claimed
 * as live by the running surface either.
 */
export function buildCodevalancheStudioSidebarLiveRunKey(
  items: readonly (WorkingRun & Pick<CodevalancheRunningWorkItem, "workspaceId" | "conversationId">)[],
): string {
  const keys = new Set<string>()
  for (const item of items) {
    if (!isCodevalancheStudioConversationWorkingRun(item)) continue
    const workspaceId = item.workspaceId?.trim()
    const conversationId = item.conversationId?.trim()
    if (!workspaceId || !conversationId) continue
    keys.add(codevalancheStudioSidebarLiveRunKey(workspaceId, conversationId))
  }
  return [...keys].sort().join("\n")
}

type WorkingRun = Pick<CodevalancheRunningWorkItem, "liveness" | "needsAttention"> & Partial<Pick<CodevalancheRunningWorkItem, "status">>

export function isCodevalancheStudioConversationWorkingRun(item: WorkingRun): boolean {
  return item.liveness === "live" && item.needsAttention === null && isCodevalancheStudioSidebarWorkingStatus(item.status)
}

/**
 * ui-1145 (owner, 9 Nov 2026: "Run failed" on the left while the row's spinner
 * kept turning). An interrupted run stays on the running-work list so it can be
 * reached (it waits for Verify / Continue / Stop), but nothing works on it: its
 * row does not spin, and it does not keep the window's own "running" mark alive.
 */
function isCodevalancheStudioSidebarWorkingStatus(status: string | undefined): boolean {
  return status !== "interrupted"
}

/**
 * The conversations the snapshot still calls WORKING, which is what keeps this
 * window's own "running" mark alive (see the misses below). The same rule as
 * the turning mark itself (`buildCodevalancheStudioSidebarLiveRunKey`): a run
 * that stopped writing and has no worker (`stale`) stays listed and reachable,
 * but nothing works on it, so it does not keep a row turning. 28 Nov 2026: it
 * used to, forever, for a run whose worker died without writing its end.
 */
export function listCodevalancheStudioSidebarWorkingConversations(
  items: readonly (Pick<CodevalancheRunningWorkItem, "conversationId" | "liveness"> & { status?: CodevalancheRunningWorkItem["status"] })[],
): ReadonlySet<string> {
  return new Set(items.filter((item) => item.liveness === "live" && isCodevalancheStudioSidebarWorkingStatus(item.status))
    .map((item) => item.conversationId?.trim()).filter((id): id is string => !!id))
}

/**
 * A run can work in a conversation its project's list has never read: an
 * automation opens a new one by itself. Those projects are read again, once per
 * run of each conversation, so the running card shows up while it works. A list
 * still to come is judged when it arrives: its read may have begun before the
 * conversation was there.
 */
export function planCodevalancheStudioSidebarLiveRunRefresh(input: {
  liveRunKeys: ReadonlySet<string>
  conversationsByWorkspace: Readonly<Record<string, readonly { id: string }[] | undefined>>
  /** Conversations a refresh was already asked for. */
  requested: ReadonlySet<string>
}): { workspaceIds: string[]; requested: Set<string> } {
  const workspaceIds = new Set<string>()
  const requested = new Set<string>()
  for (const key of input.liveRunKeys) {
    const [workspaceId = "", conversationId] = key.split("\u0000")
    const list = input.conversationsByWorkspace[workspaceId]
    if (!list || list.some((conversation) => conversation.id === conversationId)) continue
    requested.add(key)
    if (!input.requested.has(key)) workspaceIds.add(workspaceId)
  }
  return { workspaceIds: [...workspaceIds], requested }
}

export function readCodevalancheStudioSidebarLiveRunKeys(key: string): ReadonlySet<string> {
  return new Set(key ? key.split("\n") : [])
}

/**
 * The conversations whose live run is parked on the person (31 Oct 2026, sidebar
 * cards): "approval" draws "Needs OK", "question" draws "Asks you". One stable
 * string again, so the sidebar re-renders only when the set changes.
 */
export function buildCodevalancheStudioSidebarAttentionKey(
  items: readonly Pick<CodevalancheRunningWorkItem, "workspaceId" | "conversationId" | "needsAttention">[],
): string {
  const rows = new Set<string>()
  for (const item of items) {
    if (item.needsAttention !== "approval" && item.needsAttention !== "question") continue
    const workspaceId = item.workspaceId?.trim()
    const conversationId = item.conversationId?.trim()
    if (!workspaceId || !conversationId) continue
    rows.add(`${codevalancheStudioSidebarLiveRunKey(workspaceId, conversationId)}\t${item.needsAttention}`)
  }
  return [...rows].sort().join("\n")
}

export function readCodevalancheStudioSidebarAttention(key: string): ReadonlyMap<string, "approval" | "question"> {
  const result = new Map<string, "approval" | "question">()
  for (const row of key ? key.split("\n") : []) {
    const [id, kind] = row.split("\t")
    // A question outranks an approval on the same conversation: it is the one the person must answer in words.
    if (id && (kind === "approval" || kind === "question") && result.get(id) !== "question") result.set(id, kind)
  }
  return result
}

/**
 * Did a run this window drove just end (completed, failed, stopped, or parked
 * on a question)? Its own report is fresher than the snapshot, which is then
 * asked once for a fresh answer.
 */
export function didCodevalancheStudioSidebarRunEnd(
  previous: Readonly<Record<string, CodevalancheStudioSidebarTransientState>>,
  next: Readonly<Record<string, CodevalancheStudioSidebarTransientState>>,
): boolean {
  return Object.keys(previous).some((id) => previous[id] === "running" && next[id] !== "running")
}

export type CodevalancheStudioSidebarRowRunState = {
  isRunning: boolean
  isRecentlyCompleted: boolean
  isAwaitingApproval: boolean
}

/**
 * One rule for all three row call sites (project rows, task rows, organizer
 * rows). The transient map is this window's own, and is kept only for the
 * selected project; the live snapshot covers every project. A live run
 * outranks a "completed" left over from the run before it.
 */
export function resolveCodevalancheStudioSidebarRowRunState(input: {
  workspaceId: string
  conversationId: string
  isSelectedWorkspace: boolean
  transientStates: Readonly<Record<string, CodevalancheStudioSidebarTransientState>>
  liveRunKeys: ReadonlySet<string>
}): CodevalancheStudioSidebarRowRunState {
  const transient = input.isSelectedWorkspace ? input.transientStates[input.conversationId] : undefined
  const live = input.liveRunKeys.has(codevalancheStudioSidebarLiveRunKey(input.workspaceId, input.conversationId))
  const isAwaitingApproval = transient === "awaiting_approval"
  return {
    isRunning: !isAwaitingApproval && (transient === "running" || live),
    isRecentlyCompleted: transient === "completed" && !live,
    isAwaitingApproval,
  }
}

/**
 * Owner bug #161 (12 Oct 2026): a COLLAPSED folder hides its rows, and with
 * them the only mark that a conversation inside is still working. The folder
 * (a project, the Tasks section, a custom group, the whole Projects section)
 * carries the spinner itself, whatever conversation is selected.
 *
 * The same rule as a row, over every conversation the folder holds:
 * `conversations` lists them when the folder's list is loaded; for a project
 * whose list has not been read yet (`null`), the live snapshot alone names the
 * runs in that workspace, since it covers every project.
 */
export function isCodevalancheStudioSidebarFolderRunning(input: {
  workspaceId?: string
  conversations: readonly { workspaceId: string; conversationId: string }[] | null
  selectedWorkspaceId: string
  transientStates: Readonly<Record<string, CodevalancheStudioSidebarTransientState>>
  liveRunKeys: ReadonlySet<string>
}): boolean {
  const conversations = input.conversations ?? (input.workspaceId === undefined ? [] : [...input.liveRunKeys]
    .filter((key) => key.startsWith(codevalancheStudioSidebarLiveRunKey(input.workspaceId!, "")))
    .map((key) => ({ workspaceId: input.workspaceId!, conversationId: key.slice(input.workspaceId!.length + 1) })))
  return conversations.some((conversation) => resolveCodevalancheStudioSidebarRowRunState({
    workspaceId: conversation.workspaceId,
    conversationId: conversation.conversationId,
    isSelectedWorkspace: conversation.workspaceId === input.selectedWorkspaceId,
    transientStates: input.transientStates,
    liveRunKeys: input.liveRunKeys,
  }).isRunning)
}

/**
 * Owner report, 22 Oct 2026: a row kept turning hours after its run had
 * finished. The window marks a conversation "running" when it sends a run and
 * clears the mark only when it sees that run end; a run that ended while the
 * window looked elsewhere left the mark behind, and the row trusted it over the
 * snapshot that no longer listed the run.
 *
 * Each snapshot answer counts, per conversation still marked "running", how
 * many answers in a row did not list it at all. One miss is normal (a run just
 * sent may not be journaled yet); two in a row means the window's mark is the
 * only thing left saying it runs.
 */
const CODEVALANCHE_STUDIO_SIDEBAR_TRANSIENT_RUN_MISS_LIMIT = 2

export function advanceCodevalancheStudioSidebarTransientRunMisses(
  misses: ReadonlyMap<string, number>,
  transientStates: Readonly<Record<string, CodevalancheStudioSidebarTransientState>>,
  listedConversationIds: ReadonlySet<string>,
): Map<string, number> {
  const next = new Map<string, number>()
  for (const [conversationId, state] of Object.entries(transientStates)) {
    if (state !== "running" || listedConversationIds.has(conversationId)) continue
    next.set(conversationId, (misses.get(conversationId) ?? 0) + 1)
  }
  return next
}

/** The window's marks, without a "running" the snapshot has disowned. The same object when nothing drops. */
export function dropCodevalancheStudioSidebarDisownedTransientRuns(
  transientStates: Readonly<Record<string, CodevalancheStudioSidebarTransientState>>,
  misses: ReadonlyMap<string, number>,
): Readonly<Record<string, CodevalancheStudioSidebarTransientState>> {
  const disowned = Object.keys(transientStates).filter((conversationId) => transientStates[conversationId] === "running"
    && (misses.get(conversationId) ?? 0) >= CODEVALANCHE_STUDIO_SIDEBAR_TRANSIENT_RUN_MISS_LIMIT)
  if (disowned.length === 0) return transientStates
  const kept = { ...transientStates }
  for (const conversationId of disowned) delete kept[conversationId]
  return kept
}
