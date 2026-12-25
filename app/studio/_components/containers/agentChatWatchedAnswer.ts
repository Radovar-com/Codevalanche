import type { StudioChatRunLocalEntry } from "../../_state/studioReducer.ts"
import type { CodevalancheWorkspaceConversationEntry } from "../../../../lib/codevalanche/workspace/workspaceSchemas.ts"

export function selectWatchedAnswer(
  local: readonly StudioChatRunLocalEntry[],
  stored: readonly CodevalancheWorkspaceConversationEntry[] | undefined,
  runId: string | null | undefined,
  text: string | null | undefined,
  visible: (entry: CodevalancheWorkspaceConversationEntry) => boolean,
): readonly StudioChatRunLocalEntry[] {
  // A restored provider can have answered before the run itself ended.
  // Read only projected text. Leave ownership, the stream and the verdict intact.
  if (!runId || !text || !stored) return local
  const watched = local.find(entry => entry.id === `desktop-watched-assistant-${runId}`)
  if (!watched || watched.role !== "assistant" || watched.runId !== runId
    || watched.status !== "thinking" || watched.body !== "") return local
  // Check other copies before any display filters, including intentionally hidden answers.
  if (local.some(entry => entry !== watched && entry.runId === runId && entry.role === "assistant")
    || stored.some(entry => entry.kind === "agent" && entry.relatedId === runId)) return local
  if (!stored.some(entry => entry.kind === "user" && entry.relatedId === runId
    && entry.id === `message:desktop-run-user:${runId}` && visible(entry))) return local
  return local.map(entry => entry === watched ? { ...entry, body: text } : entry)
}
