import type { CodevalancheChatLiveProjection } from "./codevalancheChatLiveState.ts"
import type { BuildCodevalancheAgentStudioProjectionInput } from "./codevalancheAgentStudioProjectionTypes.ts"
import { createCodevalancheChatState } from "./codevalancheChatState.ts"
import { prepareCodevalancheChatRunOsProjection } from "./codevalancheChatRunOsSupport.ts"
import {
  presentCodevalancheAgentStudioCoreProjection,
  presentCodevalancheAgentStudioProjection,
  redactCodevalancheAgentStudioMessagePart,
} from "./codevalancheChatStudioPresentation.ts"

/** The only complete chat projection: presentation helpers read one reduced snapshot. */
export function buildCodevalancheChatProjection(input: BuildCodevalancheAgentStudioProjectionInput & {
  generatedAt?: string
  view?: "studio" | "core" | "run-os" | "steps"
  workspaceRoot?: string | null
}) {
  const events = input.events || []
  const view = input.view ?? "studio"
  const prepared = view === "studio" || view === "run-os" ? prepareCodevalancheChatRunOsProjection({
    state: input.state, events, generatedAt: input.generatedAt ?? events.at(-1)?.ts ?? new Date(0).toISOString(),
  }) : null
  const owner = createCodevalancheChatState({
    ...(view === "studio" || view === "core" ? { presentation: { state: input.state, full: view === "studio", harnessId: input.state.engine ? input.state.engine.modelChoice?.harnessId ?? null : undefined } } : {}),
    steps: view === "steps", ...(view === "steps" ? { stepsRunState: input.state } : {}), workspaceRoot: input.workspaceRoot,
    ...(prepared ? { runOs: { defaults: prepared.defaults, activeContext: prepared.activeContext, runState: input.state } } : {}),
  })
  // Canonical authority state is supplied by the journal owner. Its display
  // slices share one ordered ingress; no projection replays a second fold.
  for (const { event, position } of events.map((event, position) => ({ event, position })).sort((left, right) => left.event.seq - right.event.seq)) owner.acceptAgentEvent(event, position)
  const snapshot = owner.snapshot()
  const core = view === "studio" || view === "core" ? presentCodevalancheAgentStudioCoreProjection(input, snapshot.presentation!) : null
  return {
    ...snapshot,
    runState: input.state,
    core,
    studio: view === "studio" ? presentCodevalancheAgentStudioProjection(input,
      (snapshot.runOs?.messageParts || []).map(redactCodevalancheAgentStudioMessagePart), core!, snapshot.presentation!) : null,
    receipts: prepared?.receipts ?? null,
  }
}

/** The live view selects the same owner snapshot as the restored views. */
export function projectCodevalancheChatLiveSnapshot(snapshot: { live: unknown }): CodevalancheChatLiveProjection | null {
  return snapshot.live as CodevalancheChatLiveProjection | null
}

/** Workspace transport has no parallel display fold; it selects the shared owner snapshot. */
export function projectCodevalancheWorkspaceChat(input: {
  events: readonly import("../codevalanche/workspace/visual/agentLoopStreamEvents.ts").CodevalancheAgentLoopStreamEvent[]
  defaults: import("../codevalanche/run-os/projectionTypes.ts").CodevalancheRunAdapterDefaults
  activeContext?: import("../codevalanche/run-os/projectionTypes.ts").CodevalancheRunActiveProjectionContext
}) {
  const owner = createCodevalancheChatState({ runOs: { defaults: input.defaults, activeContext: input.activeContext } })
  for (const event of input.events) owner.acceptWorkspaceEvent(event, input.defaults)
  return owner.snapshot()
}
