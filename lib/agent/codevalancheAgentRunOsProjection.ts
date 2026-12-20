import { buildCodevalancheChatProjection } from "./codevalancheChatProjection.ts"
import type { CodevalancheAgentEvent, CodevalancheAgentRunState } from "./codevalancheAgentPlatformKernel.ts"
export type { CodevalancheAgentRunOsProjectionBundle } from "./codevalancheChatRunOsSupport.ts"
import type { CodevalancheAgentRunOsProjectionBundle } from "./codevalancheChatRunOsSupport.ts"

/** Compatibility selector for the common chat projection. */
export function buildCodevalancheAgentRunOsProjectionBundle(input: {
  state: CodevalancheAgentRunState
  events: readonly CodevalancheAgentEvent[]
  generatedAt: string
}): CodevalancheAgentRunOsProjectionBundle | null {
  const projection = buildCodevalancheChatProjection({ ...input, view: "run-os" })
  return projection.runOs && projection.receipts ? { projection: projection.runOs, receipts: projection.receipts } : null
}
