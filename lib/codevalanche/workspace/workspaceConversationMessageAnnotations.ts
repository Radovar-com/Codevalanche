import type { ProjectsAttentionMessageAnnotation } from "./workspaceProjectsAttentionMessageAnnotation.ts"

/**
 * WHAT A STORED ROW KEEPS OF HOW IT WAS SHOWN (live register #86, #90, #75 and
 * #62; 11 Oct 2026). Every field is optional: a row written before them reads
 * back unchanged and is shown as it always was.
 *
 *  - `statusLabel` + `status`: a Studio annotation row's own label and end (the
 *    usage-limit notice, "Continued after your answer"). They lived only in the
 *    WebView, so the row reached disk when the conversation was next opened,
 *    minutes late, as a plain assistant row.
 *  - `steerSegments` + `steerSegmentLead`: where steered messages cut a run's
 *    answer (`codevalancheStudioSteerSegments.ts`). They lived only in memory,
 *    so after a reload the words the model wrote BEFORE a steer sat under it.
 *  - `promptOrigin`: who opened a turn. `harness_turn` is a native Claude turn;
 *    `projects` is verified project-agent input. Only the server stamps either.
 *  - `promptBodyKind`: an explicit server-owned synthetic opening. Historical
 *    rows without this mark keep their words, even when they match a fallback.
 *  - `queueRowId`: the queue row the prompt was before its run started. Only the
 *    native server stamps it; a row written before it has none.
 */
export type CodevalancheConversationEntryAnnotations = {
  statusLabel?: string
  steerSegments?: { steerMessageId: string; at: number }[]
  steerSegmentLead?: string
  promptOrigin?: CodevalancheConversationPromptOrigin
  promptBodyKind?: "harness_turn_fallback"
  queueRowId?: string
  projectsAttentionBlock?: ProjectsAttentionMessageAnnotation
}
export type CodevalancheConversationPromptOrigin = "harness_turn" | "projects"
