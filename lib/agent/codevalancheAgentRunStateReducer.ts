import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
import { cloneCodevalancheAgentRunState } from "./codevalancheAgentRunStateHelpers.ts"
import { upcastCodevalancheAgentEvent } from "./codevalancheAgentEventUpcast.ts"
import { applyCodevalancheChatKernelEvent, createEmptyCodevalancheChatKernelState } from "./codevalancheChatKernelState.ts"
export {
  assertCodevalancheAgentRunStateAllowsMutation,
  assertCodevalancheAgentDegradationsAllowMutation,
  collectCodevalancheAgentEventDegradations,
  createEmptyCodevalancheChatKernelState as createEmptyCodevalancheAgentRunState,
} from "./codevalancheChatKernelState.ts"

/**
 * Compatibility entry point. It runs the chat owner's kernel slice directly (the same
 * function codevalancheChatState.ts applies), so the platform kernel and the prompt path
 * do not load the owner's presentation, steps, Run-OS and live slices.
 */
export function reduceCodevalancheAgentRunState(state: CodevalancheAgentRunState, event: CodevalancheAgentEvent): CodevalancheAgentRunState {
  return applyCodevalancheChatKernelEvent(cloneCodevalancheAgentRunState(state), upcastCodevalancheAgentEvent(event))
}

export function replayCodevalancheAgentRunState(events: readonly CodevalancheAgentEvent[]): CodevalancheAgentRunState {
  let state = createEmptyCodevalancheChatKernelState()
  for (const event of events) state = applyCodevalancheChatKernelEvent(state, upcastCodevalancheAgentEvent(event))
  return cloneCodevalancheAgentRunState(state)
}
