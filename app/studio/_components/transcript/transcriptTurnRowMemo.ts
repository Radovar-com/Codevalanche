import type { CodevalancheStudioChatPanelProps } from "../codevalancheStudioChatPanelProps"

/**
 * #170 (13 Oct 2026): what a transcript row reads from the chat panel's props.
 *
 * While a run streamed into a long conversation, every rendered row ran again
 * for each streamed word and each elapsed-clock second, because the panel's
 * props are a new object (with new inline handlers) every time; a 3 MB settled
 * answer was re-localized line by line on each of them. A row now renders again
 * only when one of these fields, its own turn or its fork label changes. The
 * row's `input` is typed as this pick, so a row that reads another field does
 * not compile until the field is listed here.
 */
export const CODEVALANCHE_TRANSCRIPT_ROW_PANEL_FIELDS = [
  "conversationId",
  "selectedWorkspace",
  "latestReviewRunId",
  "latestReviewCompare",
  "pendingPromptAttachments",
  "copiedChatMessageId",
  "lifecycleAction",
  "collapsedChangedFilesByMessageId",
  "aiReviewDecisions",
  "aiReviewComments",
  "onCopyChatMessage",
  "chatInputRef",
  "onChangeAgentPrompt",
  "onBranchChatMessage",
  "onToggleChangedFiles",
  "onUndoChangedFiles",
  "onReviewFileDecision",
  "onReviewHunkDecision",
  "onApplyHunkChoices",
  "onReviewHunkComment",
  "onReviewHunkCommentEdit",
  "onReviewHunkCommentDelete",
] as const satisfies readonly (keyof CodevalancheStudioChatPanelProps)[]

type CodevalancheTranscriptRowPanelField = (typeof CODEVALANCHE_TRANSCRIPT_ROW_PANEL_FIELDS)[number]
export type CodevalancheTranscriptRowPanelInput = Pick<CodevalancheStudioChatPanelProps, CodevalancheTranscriptRowPanelField>

/**
 * How far down a row's props are compared: the shared options hold the panel
 * fields, which hold lists, which hold runs; a turn holds its entry, which
 * holds its lists. Below that, the same object or a new render.
 */
export const CODEVALANCHE_TRANSCRIPT_ROW_COMPARE_DEPTH = 3

function isPlainRecord(value: object): value is Record<string, unknown> {
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Equal for a render: the same value, or arrays and plain objects whose members
 * are, `depth` levels down. A Map, a class instance or a function is equal only
 * to itself, so nothing that cannot be read member by member is ever assumed
 * unchanged.
 */
export function isSameTranscriptRowValue(left: unknown, right: unknown, depth: number): boolean {
  if (Object.is(left, right)) return true
  if (depth <= 0 || typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
    for (let index = 0; index < left.length; index += 1) {
      if (!isSameTranscriptRowValue(left[index], right[index], depth - 1)) return false
    }
    return true
  }
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false
  const keys = Object.keys(left)
  if (keys.length !== Object.keys(right).length) return false
  for (const key of keys) {
    if (!Object.hasOwn(right, key) || !isSameTranscriptRowValue(left[key], right[key], depth - 1)) return false
  }
  return true
}

/** One memoized row's props: the list's shared options, its turn, its own resolved run records, and what it reads from the fork maps. */
export type CodevalancheTranscriptTurnRowComparable = {
  shared: object
  turn: object
  originLabel: string | undefined
  forkDivider: { readonly sourceTitle: string | null } | undefined
  answeredBelow?: boolean
  continuationTargetId?: string | null
  beforeLatestTurn?: boolean
  rowWorkspaceRun?: object | null
  rowDesktopRun?: object | null
  rowAttachmentDeliveryRun?: object | null
}

/** The memo comparator: the shared options are reused by the list when unchanged, so they compare by identity. */
export function isSameCodevalancheTranscriptTurnRow(
  previous: CodevalancheTranscriptTurnRowComparable,
  next: CodevalancheTranscriptTurnRowComparable,
): boolean {
  return previous.shared === next.shared
    && previous.originLabel === next.originLabel
    && previous.answeredBelow === next.answeredBelow
    && (previous.continuationTargetId ?? null) === (next.continuationTargetId ?? null)
    && previous.beforeLatestTurn === next.beforeLatestTurn
    && isSameTranscriptRowValue(previous.forkDivider, next.forkDivider, 1)
    && isSameTranscriptRowValue(previous.rowWorkspaceRun ?? null, next.rowWorkspaceRun ?? null, CODEVALANCHE_TRANSCRIPT_ROW_COMPARE_DEPTH)
    && isSameTranscriptRowValue(previous.rowDesktopRun ?? null, next.rowDesktopRun ?? null, CODEVALANCHE_TRANSCRIPT_ROW_COMPARE_DEPTH)
    && isSameTranscriptRowValue(previous.rowAttachmentDeliveryRun ?? null, next.rowAttachmentDeliveryRun ?? null, CODEVALANCHE_TRANSCRIPT_ROW_COMPARE_DEPTH)
    && isSameTranscriptRowValue(previous.turn, next.turn, CODEVALANCHE_TRANSCRIPT_ROW_COMPARE_DEPTH)
}
