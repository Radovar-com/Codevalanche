import type { CodevalancheAgentLoopStreamEvent } from "../codevalanche/workspace/visual/agentLoopStreamEvents.ts"

type WorkspaceData<T extends CodevalancheAgentLoopStreamEvent["type"]> = Extract<CodevalancheAgentLoopStreamEvent, { type: T }>["data"]

/** Exact wire facts plus assembled message text; no workspace event is silently discarded. */
export type CodevalancheChatWorkspaceProjection = {
  revision: number
  droppedEvents: Array<{ type: string; reason: "stale_context" | "unsupported_event_type" | "invalid_payload" }>
  session: WorkspaceData<"session_started"> | null
  intent: WorkspaceData<"intent_parsed"> | null
  plan: WorkspaceData<"plan_ready"> | null
  tools: WorkspaceData<"tool_completed">[]
  operations: WorkspaceData<"operation_applied">[]
  files: string[]
  preview: WorkspaceData<"preview_rerendered"> | null
  messages: Array<{ messageId: string; text: string; completed: boolean; runId?: string; source?: string }>
  quota: WorkspaceData<"subscription_quota_paused"> | null
  errors: WorkspaceData<"error">[]
  result: WorkspaceData<"final_result"> | null
}
