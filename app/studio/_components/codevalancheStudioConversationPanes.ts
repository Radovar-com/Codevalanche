/**
 * THE PANES OF EACH CONVERSATION (owner, 14 Oct 2026, afternoon: "what I
 * activate from the right-hand bar inside a conversation must be kept ONLY on
 * that conversation").
 *
 * Each conversation has its own panes: which are open, their split tree with
 * its ratios, the maximized one and each pane's tab. A conversation that never
 * opened a pane shows none; a new conversation and a New task start with
 * none. Switching conversations never carries panes over and never wipes
 * another conversation's; coming back restores them. A New task that becomes
 * a conversation with its first message keeps its panes, and the next New task
 * starts empty (the rule the 12 Oct side panel had, #162).
 *
 * What the panes SHOW stays where it lives: the Files editor's buffer and its
 * open files are the project's (the shell's file editor controller), the
 * Browser's tabs and the side chats are each conversation's own
 * (codevalancheStudioConversationBrowserScope.ts, codevalancheStudioSideChatTabs.ts).
 *
 * The store keeps the conversations touched in this window in memory (the
 * maximized pane and the panes "Toggle side panel" closed live only here) and
 * each conversation's layout on this computer (codevalancheStudioPaneLayoutStorage.ts).
 * Free of React: the hook subscribes to it, and every rule is unit-tested.
 */
import { isDraftWorkspaceConversationId } from "../../../lib/codevalanche/workspace/workspaceConversationTypes.ts"
import { announceCodevalancheDurableRendererPreference } from "../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import {
  createEmptyCodevalanchePaneLayout,
  type CodevalanchePaneLayout,
  type CodevalanchePaneNode,
} from "./codevalancheStudioPaneLayout.ts"
import {
  CODEVALANCHE_STUDIO_PANE_LAYOUT_CONVERSATIONS_MAX,
  hasStoredCodevalancheStudioPaneLayout,
  readCodevalancheStudioPaneLayout,
  removeCodevalancheStudioPaneLayout,
  resolveCodevalancheStudioPaneLayoutStorage,
  writeCodevalancheStudioPaneLayout,
  type CodevalancheStudioPaneLayoutScope,
  type CodevalancheStudioPaneLayoutStorage,
} from "./codevalancheStudioPaneLayoutStorage.ts"
import type { CodevalancheStudioPaneKind } from "./codevalancheStudioPaneRegistry.ts"

type Layout = CodevalanchePaneLayout<CodevalancheStudioPaneKind>
type Root = CodevalanchePaneNode<CodevalancheStudioPaneKind>

export function buildCodevalancheStudioConversationPaneKey(workspaceId: string | null, conversationId: string): string {
  return `${workspaceId ?? ""}\u0000${conversationId}`
}

const keyOf = (scope: CodevalancheStudioPaneLayoutScope) => buildCodevalancheStudioConversationPaneKey(scope.workspaceId, scope.conversationId)

/**
 * A New task that just became a conversation is the same conversation: what
 * it had goes with it. Recognised as a move from the project's draft to a
 * conversation that was not listed when the draft was entered (so it was
 * created from it) and has nothing of its own yet.
 */
export function isCodevalancheStudioConversationDraftHandoff(input: {
  from: { workspaceId: string | null; conversationId: string; listedConversationIds: ReadonlySet<string> }
  to: { workspaceId: string | null; conversationId: string }
  /** The conversation it goes to already has state of its own. */
  toHasOwn: boolean
}): boolean {
  const { from, to } = input
  return isDraftWorkspaceConversationId(from.conversationId)
    && !isDraftWorkspaceConversationId(to.conversationId)
    && from.workspaceId !== null
    && from.workspaceId === to.workspaceId
    && !from.listedConversationIds.has(to.conversationId)
    && !input.toHasOwn
}

/** Moves `key` last in an insertion-ordered map and keeps the newest `max`. */
function remember<V>(map: Map<string, V>, key: string, value: V, max: number) {
  map.delete(key)
  map.set(key, value)
  while (map.size > max) map.delete(map.keys().next().value!)
}

export function createCodevalancheStudioConversationPaneStore(options: {
  /** This computer's storage, asked at each use; null keeps the panes in memory only. */
  storage?: () => CodevalancheStudioPaneLayoutStorage | null
  announce?: (key: string, value: string | null) => void
  max?: number
} = {}) {
  const max = options.max ?? CODEVALANCHE_STUDIO_PANE_LAYOUT_CONVERSATIONS_MAX
  const storage = options.storage ?? resolveCodevalancheStudioPaneLayoutStorage
  const announce = options.announce ?? announceCodevalancheDurableRendererPreference
  const layouts = new Map<string, Layout>()
  const closedRoots = new Map<string, Root>()
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const listener of [...listeners]) listener()
  }
  // The pane layout keeps its reference until it changes.
  const read = (scope: CodevalancheStudioPaneLayoutScope): Layout => {
    const key = keyOf(scope)
    const kept = layouts.get(key)
    if (kept) return kept
    const loaded = readCodevalancheStudioPaneLayout(scope, storage())
    remember(layouts, key, loaded, max)
    return loaded
  }
  // A conversation that never had panes reads as the one empty layout; anything else is its own.
  const has = (scope: CodevalancheStudioPaneLayoutScope) => {
    const kept = layouts.get(keyOf(scope))
    return (kept !== undefined && kept !== createEmptyCodevalanchePaneLayout()) || hasStoredCodevalancheStudioPaneLayout(scope, storage())
  }
  return {
    read,
    has,
    change(scope: CodevalancheStudioPaneLayoutScope, update: (layout: Layout) => Layout) {
      const current = read(scope)
      const next = update(current)
      if (next === current) return
      remember(layouts, keyOf(scope), next, max)
      writeCodevalancheStudioPaneLayout(scope, next, storage(), announce)
      emit()
    },
    /** A New task's open and closed panes move to the conversation it created. */
    handOff(from: CodevalancheStudioPaneLayoutScope, to: CodevalancheStudioPaneLayoutScope) {
      const fromKey = keyOf(from)
      const toKey = keyOf(to)
      if (fromKey === toKey || !has(from)) return
      const moving = read(from)
      layouts.delete(fromKey)
      remember(layouts, toKey, moving, max)
      const closedRoot = closedRoots.get(fromKey)
      closedRoots.delete(fromKey)
      if (closedRoot) remember(closedRoots, toKey, closedRoot, max)
      removeCodevalancheStudioPaneLayout(from, storage(), announce)
      writeCodevalancheStudioPaneLayout(to, moving, storage(), announce)
      emit()
    },
    /** Forget the saved panes when the next New task starts. */
    forget(scope: CodevalancheStudioPaneLayoutScope) {
      const key = keyOf(scope)
      const changed = has(scope) || closedRoots.has(key)
      layouts.delete(key)
      closedRoots.delete(key)
      // Explicit reset also forgets a durable entry this boot could not read.
      removeCodevalancheStudioPaneLayout(scope, storage(), announce)
      if (changed) emit()
    },
    rememberClosed: (scope: CodevalancheStudioPaneLayoutScope, root: Root) => remember(closedRoots, keyOf(scope), root, max),
    closed: (scope: CodevalancheStudioPaneLayoutScope) => closedRoots.get(keyOf(scope)) ?? null,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  }
}
