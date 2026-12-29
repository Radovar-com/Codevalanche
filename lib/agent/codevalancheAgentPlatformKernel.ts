/** The run types the window reads. The engine that runs them is Rust (codevalanche-agent-runtime). */
import type { CodevalancheAgentExternalRunSelection } from "./codevalancheAgentRunSelection.ts"

export type { CodevalancheAgentEventKind } from "./codevalancheAgentEventKinds.ts"
export type * from "./codevalancheAgentWireTypes.ts"

export type CodevalancheAgentExternalAgentRunInput = import("../projects/codevalancheProjectsInputMarker.ts").CodevalancheProjectsInputMetadata & {
  executionContext?: import("../codevalanche/workspace/workspaceExecutionContext.ts").CodevalancheComposerExecutionContext
  workspaceRoot: string
  prompt: string
  displayPrompt?: string
  reasoningEffort?: string
  nativeParameter?: import("../ai/codevalancheComposerFastModeCapability.ts").CodevalancheComposerNativeParameter
  /** Trusted-channel attachment identity: IDs only, resolved server-side. */
  attachmentBatchId?: string
  attachmentIds?: string[]
} & CodevalancheAgentExternalRunSelection
