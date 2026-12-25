import type { StudioChatRunPromptDraft } from "./studioComposerRunDraftStorage.ts"

/**
 * Messages that left New task and could not get a conversation, until New
 * task's box shows them. Kept beside the page, by account and project: the
 * answer can arrive after another project was opened, or while the next message
 * is still leaving that same box.
 */
const waiting = new Map<string, StudioChatRunPromptDraft[]>()
const boxes = new Map<string, () => void>()
/** Those whose words are already in New task's saved box. */
const saved = new WeakSet<StudioChatRunPromptDraft>()

export function holdAgentChatReturnedMessage(box: string, draft: StudioChatRunPromptDraft) {
  waiting.set(box, [...(waiting.get(box) ?? []), draft])
}

export function readAgentChatUnsavedReturnedMessages(box: string): StudioChatRunPromptDraft[] {
  return (waiting.get(box) ?? []).filter((draft) => !saved.has(draft))
}

export const markAgentChatReturnedMessageSaved = (draft: StudioChatRunPromptDraft) => { saved.add(draft) }
/** Those that stand as their own bubble: its saved copy is theirs, and nothing is left to put in the box. */
const apart = new WeakSet<StudioChatRunPromptDraft>()
export const markAgentChatReturnedMessageApart = (draft: StudioChatRunPromptDraft) => { apart.add(draft) }
export const isAgentChatReturnedMessageApart = (draft: StudioChatRunPromptDraft) => apart.has(draft)
export const isAgentChatReturnedMessageSaved = (draft: StudioChatRunPromptDraft) => saved.has(draft)

export function takeAgentChatReturnedMessages(box: string): StudioChatRunPromptDraft[] {
  const taken = waiting.get(box) ?? []
  waiting.delete(box)
  return taken
}

/** The project's chat on screen, which owns its New task box. */
export function openAgentChatReturnedMessages(box: string, show: () => void): () => void {
  boxes.set(box, show)
  return () => { if (boxes.get(box) === show) boxes.delete(box) }
}

/** Asks the project's chat to show or save what waits. False when that project is not open. */
export function showAgentChatReturnedMessages(box: string): boolean {
  const show = boxes.get(box)
  show?.()
  return show !== undefined
}
