import type { CodevalancheRunEventEnvelope } from "./contracts.ts"
import type { adaptCurrentEventLikeInputsToCodevalancheRunEvents } from "./projectionInputAdapter.ts"
import type { CodevalancheRunActiveProjectionContext, CodevalancheRunCurrentEventLike, CodevalancheRunCurrentViewModelProjection } from "./projectionTypes.ts"

export {
  adaptCodevalancheAgentEventToCodevalancheRunEvent,
  adaptCurrentEventLikeInputsToCodevalancheRunEvents,
  buildCodevalancheRunAdapterDefaults,
} from "./projectionInputAdapter.ts"

export type {
  CodevalancheAgentEventLike,
  CodevalancheAgentLoopStreamEventLike,
  CodevalancheClarificationRequestLike,
  CodevalancheRunActiveProjectionContext,
  CodevalancheRunAdapterDefaults,
  CodevalancheRunCurrentEventLike,
  CodevalancheRunCurrentViewModelProjection,
  CodevalancheRunDroppedProjectionEvent,
  CodevalancheRunProjectedApproval,
  CodevalancheRunProjectedError,
  CodevalancheRunProjectedMessage,
  CodevalancheRunProjectedMessagePart,
  CodevalancheRunProjectedMessagePartKind,
  CodevalancheRunProjectedMessagePartStatus,
  CodevalancheRunProjectedQuestion,
  CodevalancheRunProjectedTool,
  CodevalancheWorkspaceConversationEntryLike,
} from "./projectionTypes.ts"

import { normalizeCodevalancheCurrentChatEvents } from "../../agent/codevalancheChatEvent.ts"
import { createCodevalancheChatState } from "../../agent/codevalancheChatState.ts"

export function projectCurrentEventLikeInputsToCodevalancheRunViewModel(input: {
  events: readonly CodevalancheRunCurrentEventLike[]
  defaults: Parameters<typeof adaptCurrentEventLikeInputsToCodevalancheRunEvents>[0]["defaults"]
  activeContext?: CodevalancheRunActiveProjectionContext
}): CodevalancheRunCurrentViewModelProjection {
  const owner = createCodevalancheChatState({ runOs: { activeContext: input.activeContext } })
  const events = normalizeCodevalancheCurrentChatEvents(input)
  const seq = (event: typeof events[number]) => event.source === "workspace" ? event.runEvents[0]?.seq ?? 0 : event.source === "run-os" ? event.runEvent.seq : event.event.seq
  for (const event of events.sort((left, right) => seq(left) - seq(right))) owner.accept(event)
  return owner.snapshot().runOs!
}

/** Compatibility selector. All event reduction belongs to the shared chat state owner. */
export function projectCodevalancheRunEventsToCurrentViewModel(input: {
  events: readonly CodevalancheRunEventEnvelope[]
  activeContext?: CodevalancheRunActiveProjectionContext
}): CodevalancheRunCurrentViewModelProjection {
  const owner = createCodevalancheChatState({ runOs: { activeContext: input.activeContext } })
  for (const event of [...input.events].sort((left, right) => left.seq - right.seq)) owner.acceptRunEvent(event)
  return owner.snapshot().runOs!
}
