import { compareCodevalancheAgentStudioRunHistoryItems, type CodevalancheAgentStudioRunHistoryItem } from "./codevalancheAgentStudioProjection.ts"
import { hasCodevalancheAgentRunStatusCapability } from "./codevalancheAgentRunStatusTable.ts"

function keepsNewerRunHistoryRow(current: CodevalancheAgentStudioRunHistoryItem, incoming: CodevalancheAgentStudioRunHistoryItem): boolean {
  if (current.lastSeq !== incoming.lastSeq) return current.lastSeq > incoming.lastSeq
  if (!current.nativeRunStatus) return false
  return !incoming.nativeRunStatus || (
    hasCodevalancheAgentRunStatusCapability(current.nativeRunStatus, "terminal") &&
    !hasCodevalancheAgentRunStatusCapability(incoming.nativeRunStatus, "terminal")
  )
}

/** Only the engine's list says which files reached the agent; the row this window builds when a run ends cannot (N112). */
function keepsConfirmedFiles(row: CodevalancheAgentStudioRunHistoryItem, other: CodevalancheAgentStudioRunHistoryItem | undefined): CodevalancheAgentStudioRunHistoryItem {
  return row.confirmedAttachments || !other?.confirmedAttachments ? row : { ...row, confirmedAttachments: other.confirmedAttachments }
}

// The caller partitions by workspace. A run id alone does not identify a conversation.
export function mergePublishedRunHistoryItem(
  current: readonly CodevalancheAgentStudioRunHistoryItem[],
  row: CodevalancheAgentStudioRunHistoryItem,
): CodevalancheAgentStudioRunHistoryItem[] | null {
  const same = (run: CodevalancheAgentStudioRunHistoryItem) => run.runId === row.runId && run.conversationId === row.conversationId
  const existing = current.find(same)
  if (existing && keepsNewerRunHistoryRow(existing, row)) return null
  return [keepsConfirmedFiles(row, existing), ...current.filter(run => !same(run))].sort(compareCodevalancheAgentStudioRunHistoryItems)
}

function historyKey(row: CodevalancheAgentStudioRunHistoryItem) {
  return JSON.stringify([row.conversationId, row.runId])
}

export function mergeRunHistoryRead(
  current: readonly CodevalancheAgentStudioRunHistoryItem[],
  received: readonly CodevalancheAgentStudioRunHistoryItem[],
  publishedDuringRead: ReadonlySet<string>,
  conversationId: string,
  complete: boolean,
): CodevalancheAgentStudioRunHistoryItem[] {
  const currentById = new Map(current.map(row => [historyKey(row), row]))
  const nextById = new Map<string, CodevalancheAgentStudioRunHistoryItem>()
  // Legacy rows omit the conversation. Resolve a unique owner independently
  // of page order, and leave existing rows alone if ownership is ambiguous.
  const owners = new Map<string, string | null>()
  if (received.some(row => !row.conversationId?.trim())) {
    for (const rows of [current, received]) {
      for (const row of rows) {
        if (!row.conversationId?.trim()) continue
        const owner = owners.get(row.runId)
        owners.set(row.runId, owner === undefined || owner === row.conversationId ? row.conversationId : null)
      }
    }
  }
  const ambiguous = new Set<string>()
  for (const row of received) {
    const owner = row.conversationId?.trim() ? row.conversationId : owners.get(row.runId)
    if (owner === null) {
      ambiguous.add(row.runId)
      continue
    }
    const scope = owner ?? conversationId
    const scoped = row.conversationId === scope ? row : { ...row, conversationId: scope }
    const key = historyKey(scoped)
    const previous = nextById.get(key) ?? currentById.get(key)
    if (previous && keepsNewerRunHistoryRow(previous, scoped)) {
      nextById.set(key, keepsConfirmedFiles(previous, scoped))
    } else {
      nextById.set(key, complete ? scoped : keepsConfirmedFiles(scoped, previous))
    }
  }
  // An omitted row from another visit can still serve that conversation.
  // Only a complete read can evict an older row from this visit.
  for (const row of current) {
    const key = historyKey(row)
    if (!nextById.has(key) && (!complete || row.conversationId !== conversationId || publishedDuringRead.has(row.runId) || ambiguous.has(row.runId))) {
      nextById.set(key, row)
    }
  }
  return [...nextById.values()].sort(compareCodevalancheAgentStudioRunHistoryItems)
}
