// Client-safe conversation-search presentation contract.
//
// Whole-body matching, snippet placement, ordering, and pagination live in
// codevalanche-index-core. The Studio still normalizes its local title filter
// with the same user-facing rule and consumes the Rust hit shape from here.

const COMBINING_MARKS_PATTERN = /[\u0300-\u036f]/g

export function normalizeConversationSearchNeedle(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(COMBINING_MARKS_PATTERN, "")
}

export type CodevalancheWorkspaceConversationSearchHit = {
  conversationId: string
  messageId: string
  role: "user" | "assistant"
  createdAt: string
  /** Bounded original-text window around the first match. */
  snippet: string
  /** UTF-16 code-unit start of the first match inside `snippet`. */
  snippetMatchStart: number
  /** UTF-16 code-unit length of the first match inside `snippet`. */
  snippetMatchLength: number
  /** Multi-token phrase score; absent for the historical single-token order. */
  relevance?: number
  /** #62: the hit is in a turn Claude Code started by itself (the stored row's own `promptOrigin`). */
  promptOrigin?: import("./workspaceConversationMessageAnnotations.ts").CodevalancheConversationPromptOrigin
  /** COR-S: the match is inside a folded step of the answer's run, not in its words. */
  matchIn?: "step"
  /** COR-S: the run and the step the match is in (with `matchIn: "step"`). */
  runId?: string
  stepId?: string
}

export type CodevalancheWorkspaceConversationSearchPage = {
  results: CodevalancheWorkspaceConversationSearchHit[]
  /** Opaque cursor for the next page, or null when this page is the last. */
  nextCursor: string | null
  totalMatches: number
}
