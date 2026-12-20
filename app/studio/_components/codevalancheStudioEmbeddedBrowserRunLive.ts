/**
 * "Is a run of this project live?", for the agent's browser worker (lot C ·
 * C6, 25 Sep 2026): the worker asks the server for commands only then, since
 * only a run creates them. Pure, so the two readings can be tested in Node;
 * `useCodevalancheEmbeddedBrowserRunLive.ts` wires them to the Studio.
 */
import type { CodevalancheRunningWorkItem } from "../../../lib/agent/codevalancheAgentRunningWork.ts"
import type { StudioConversationTransientState } from "./containers/studioConversationProjectionState.ts"

/**
 * A conversation of the project has a run this Studio started (or is
 * following) that has not ended: running, or waiting on an approval.
 * `conversationKeyPrefix` is `buildStudioChatConversationKey(workspaceId, "")`.
 */
export function hasCodevalancheStudioConversationRunLive(
  states: Readonly<Record<string, StudioConversationTransientState>>,
  conversationKeyPrefix: string,
): boolean {
  if (!conversationKeyPrefix) return false
  return Object.entries(states).some(([key, state]) =>
    key.startsWith(conversationKeyPrefix) && (state === "running" || state === "awaiting_approval"))
}

/**
 * The profile's Running list holds a live run of the project: also a run
 * started elsewhere (the phone, an automation, another window) or one this
 * page re-attached to after a reload. A stale row (nothing moved for ten
 * minutes and no worker holds it) is not a run that will ask for a page.
 */
export function hasCodevalancheRunningWorkLiveInWorkspace(
  items: readonly Pick<CodevalancheRunningWorkItem, "workspaceId" | "liveness">[],
  workspaceId: string | null,
): boolean {
  if (!workspaceId) return false
  return items.some((item) => item.workspaceId === workspaceId && item.liveness === "live")
}
