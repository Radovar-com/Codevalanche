import type {
  CodevalancheWorkspaceConversationAutomationProvenance,
} from "../../codevalanche/workspace/workspaceConversationTypes.ts"

/**
 * "Show automation runs in Tasks" — one preference, and a very narrow one.
 *
 * WHAT IT IS. A VISIBILITY filter over the sidebar / task list. Nothing else.
 * It does not start an automation, stop one, pause one, delete one, or change a
 * schedule; turning it off is not a way to make an automation stop running, and
 * `projectCodevalancheAutomationTaskVisibility` is a pure read that returns rows
 * — it has no channel through which it could mutate anything.
 *
 * WHERE IT LIVES. Automations settings, NOT General. General is where somebody
 * looks for notifications and language; a person hunting for "why are these
 * automation threads filling my sidebar" looks under Automations, and a
 * preference filed away from its subject is a preference nobody finds.
 *
 * WHAT IT NEVER HIDES. Two kinds of thread ignore the toggle entirely, because
 * hiding them would lose something rather than tidy something:
 *
 *  - a DEDICATED thread is one the user opened and works in themselves; it
 *    happens to be bound to an automation, but it is their conversation, and a
 *    visibility preference about runs must not swallow it;
 *  - an INTERNAL thread (thread-retention and the scheduler's own bookkeeping,
 *    the heartbeat-owned kind) was never a task and is never listed in Tasks —
 *    with the toggle on OR off. Turning the toggle on must not suddenly surface
 *    housekeeping the user never created.
 *
 * AND WHAT IS ALWAYS REACHABLE. Every automation-owned thread, of every kind,
 * stays listed on that automation's own detail page regardless of this setting
 * — see `isCodevalancheAutomationThreadVisibleOnAutomationDetail`. The setting
 * declutters one surface; it never makes a run unreachable.
 */

export type CodevalancheDesktopAutomationsSettings = {
  /**
   * ON by default, because that is what the app already does. A default of OFF
   * would make an upgrade look like every automation thread was deleted.
   */
  readonly showAutomationRunsInTasks: boolean
}

export function createDefaultCodevalancheDesktopAutomationsSettings(): CodevalancheDesktopAutomationsSettings {
  return { showAutomationRunsInTasks: true }
}

/**
 * A missing or malformed block normalizes to ON — the shipped behaviour.
 *
 * Note this is `!== false` rather than `=== true`, the opposite of the power and
 * archive blocks, and deliberately so. Those default to OFF because the safe
 * answer is "do nothing"; here the safe answer is "show the user their rows",
 * since the failure mode of guessing wrong is hiding conversations rather than
 * acting without consent.
 */
export function normalizeCodevalancheDesktopAutomationsSettings(
  input: unknown,
): CodevalancheDesktopAutomationsSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return createDefaultCodevalancheDesktopAutomationsSettings()
  }
  return {
    showAutomationRunsInTasks:
      (input as Record<string, unknown>).showAutomationRunsInTasks !== false,
  }
}

/**
 * Who owns a conversation thread.
 *
 * Supplied by the caller rather than derived here: current rows carry the fact
 * in the canonical conversation ledger, while the bounded automation-run
 * ledger may backfill legacy null rows for one read. This module stays free of
 * I/O so the precedence rules are provable with `node --test`.
 */
export type CodevalancheAutomationThreadOwnership =
  /** A person started this thread. */
  | { readonly kind: "none" }
  /** An ordinary agent-automation run wrote this thread. */
  | { readonly kind: "run"; readonly automationId: string }
  /** The automation's persistent thread, which the user opens and works in. */
  | { readonly kind: "dedicated"; readonly automationId: string }
  /** Thread-retention / heartbeat bookkeeping. Never a task. */
  | { readonly kind: "internal"; readonly automationId: string }

export type CodevalancheAutomationTaskRow<T> = {
  readonly row: T
  readonly ownership: CodevalancheAutomationThreadOwnership
}

export function isCodevalancheAutomationThreadVisibleInTasks(
  ownership: CodevalancheAutomationThreadOwnership,
  settings: CodevalancheDesktopAutomationsSettings,
): boolean {
  switch (ownership.kind) {
    case "none":
    case "dedicated":
      return true
    case "internal":
      return false
    case "run":
      return settings.showAutomationRunsInTasks
  }
}

/** Every automation-owned thread stays on its automation's page, always. */
export function isCodevalancheAutomationThreadVisibleOnAutomationDetail(
  ownership: CodevalancheAutomationThreadOwnership,
): boolean {
  return ownership.kind !== "none"
}

/** Translate the canonical conversation-ledger vocabulary to UI semantics. */
export function projectCodevalancheAutomationProvenanceOwnership(
  provenance: CodevalancheWorkspaceConversationAutomationProvenance,
): CodevalancheAutomationThreadOwnership {
  switch (provenance.kind) {
    case "standalone":
      return { kind: "run", automationId: provenance.automationId }
    case "dedicated":
      return { kind: "dedicated", automationId: provenance.automationId }
    case "heartbeat":
      return { kind: "internal", automationId: provenance.automationId }
  }
}

/**
 * Filter a task list. Order is preserved and rows are returned by identity, so
 * the caller can be sure nothing was rewritten on the way through.
 */
export function projectCodevalancheAutomationTaskVisibility<T>(
  rows: readonly CodevalancheAutomationTaskRow<T>[],
  settings: CodevalancheDesktopAutomationsSettings,
): readonly T[] {
  return rows
    .filter((entry) => isCodevalancheAutomationThreadVisibleInTasks(entry.ownership, settings))
    .map((entry) => entry.row)
}

/**
 * Build the ownership map for one workspace from durable conversation
 * provenance, with bounded run history as legacy backfill only.
 *
 * `internal` wins over `run` when both claim the same conversation: a retention
 * job that happens to reuse a thread is still housekeeping, and the more
 * restrictive answer is the one that cannot surface something unexpected.
 */
export function buildCodevalancheAutomationThreadOwnership(input: {
  /** Canonical durable ownership. Present values always win over run history. */
  readonly conversations?: readonly {
    readonly conversationId: string
    readonly automationProvenance: CodevalancheWorkspaceConversationAutomationProvenance | null
  }[]
  readonly runs: readonly {
    readonly automationId: string
    readonly conversationId?: string
    readonly kind?: "agent" | "thread_retention"
  }[]
  /** Conversation ids the user has bound to an automation as its own thread. */
  readonly dedicatedConversationIds?: readonly string[]
}): ReadonlyMap<string, CodevalancheAutomationThreadOwnership> {
  const dedicated = new Set(input.dedicatedConversationIds ?? [])
  const ownership = new Map<string, CodevalancheAutomationThreadOwnership>()
  const persistedConversationIds = new Set<string>()
  for (const conversation of input.conversations ?? []) {
    const conversationId = conversation.conversationId.trim()
    if (!conversationId || !conversation.automationProvenance) continue
    ownership.set(
      conversationId,
      projectCodevalancheAutomationProvenanceOwnership(conversation.automationProvenance),
    )
    persistedConversationIds.add(conversationId)
  }
  for (const run of input.runs) {
    const conversationId = run.conversationId?.trim()
    if (!conversationId) continue
    // Bounded run history may backfill a legacy null row for this read, but it
    // can never clear or override ownership persisted in the conversation.
    if (persistedConversationIds.has(conversationId)) continue
    if (dedicated.has(conversationId)) {
      ownership.set(conversationId, { kind: "dedicated", automationId: run.automationId })
      continue
    }
    const kind = run.kind === "thread_retention" ? "internal" : "run"
    const existing = ownership.get(conversationId)
    if (existing?.kind === "internal" || existing?.kind === "dedicated") continue
    ownership.set(conversationId, { kind, automationId: run.automationId })
  }
  return ownership
}

export function readCodevalancheAutomationThreadOwnership(
  ownership: ReadonlyMap<string, CodevalancheAutomationThreadOwnership>,
  conversationId: string,
): CodevalancheAutomationThreadOwnership {
  return ownership.get(conversationId) ?? { kind: "none" }
}

/**
 * Keyed by workspace AND conversation, because conversation ids are only unique
 * within a workspace. A conversation-only key would hide an unrelated row in
 * another project that happened to share an id.
 */
export function buildCodevalancheAutomationOwnershipKey(
  workspaceId: string,
  conversationId: string,
): string {
  return `${workspaceId}:${conversationId}`
}

/**
 * The sidebar filter, kept here rather than in the React hook so it is provable
 * with `node --test` and has no path to a browser global.
 *
 * FAIL-OPEN, and deliberately the opposite of the sweep. A workspace whose run
 * ledger could not be read contributes no ownership entries, so its threads are
 * treated as the user's own and stay VISIBLE: the cost of guessing wrong here is
 * a row somebody did not want to see, while in the sweep it would be a
 * conversation archived that should not have been.
 */
export function filterCodevalancheAutomationRunRows<
  T extends {
    readonly workspace: { readonly id: string }
    readonly conversation: {
      readonly id: string
      readonly automationProvenance?: CodevalancheWorkspaceConversationAutomationProvenance | null
    }
  },
>(
  rows: readonly T[],
  input: {
    readonly settings: CodevalancheDesktopAutomationsSettings
    readonly ownership: ReadonlyMap<string, CodevalancheAutomationThreadOwnership>
  },
): readonly T[] {
  return rows.filter((row) => {
    const durable = row.conversation.automationProvenance
    const ownership = durable
      ? projectCodevalancheAutomationProvenanceOwnership(durable)
      : input.ownership.get(
          buildCodevalancheAutomationOwnershipKey(row.workspace.id, row.conversation.id),
        ) ?? { kind: "none" as const }
    return isCodevalancheAutomationThreadVisibleInTasks(ownership, input.settings)
  })
}
