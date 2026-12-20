import { createCodevalancheChatState } from "./codevalancheChatState.ts"
import type { CodevalancheAgentEvent } from "./codevalancheAgentPlatformKernel.ts"
import type { CodevalancheAgentStudioTimelineItem } from "./codevalancheAgentStudioProjectionTypes.ts"

export * from "./codevalancheAgentStudioTimelineEvents.ts"

export function buildCodevalancheAgentStudioTimeline(events: readonly CodevalancheAgentEvent[]): CodevalancheAgentStudioTimelineItem[] {
  const owner = createCodevalancheChatState({ presentation: { full: true } })
  for (const event of [...events].sort((left, right) => left.seq - right.seq)) owner.acceptAgentEvent(event)
  return owner.snapshot().presentation!.timeline
}
