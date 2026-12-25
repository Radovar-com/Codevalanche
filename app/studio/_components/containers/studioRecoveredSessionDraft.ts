import type { CodevalancheSessionDraft, CodevalancheSessionSnapshot } from "@/lib/codevalanche/recovery/sessionSnapshotContract.ts"

/**
 * The words the session record held when this page started.
 *
 * Windows probe, 25 Dec 2026: the page died a moment after the last key. The project's file did not have the
 * text yet, the session record did; the page that came back read only the file, showed an empty box, and its
 * first autosave wrote that emptiness over the only copy left.
 *
 * The recovery read runs before autosave may write, so what it brought is kept here for the composer, which
 * takes it when it is newer than the project's file.
 */
type SessionWords = { workspaceId: string; conversationId: string; draft: CodevalancheSessionDraft }

let words: SessionWords | null = null
let answered = false
let waiting: (() => void)[] = []

/** What the first recovery read that answered brought. Later reads may already show what this page wrote. */
export function keepRecoveredSessionDraft(snapshot: Pick<CodevalancheSessionSnapshot, "project" | "conversationId" | "draft"> | null): void {
  if (answered) return
  answered = true
  if (snapshot?.project && snapshot.conversationId && snapshot.draft?.body.trim()) {
    words = { workspaceId: snapshot.project.workspaceId, conversationId: snapshot.conversationId, draft: snapshot.draft }
  }
  for (const answer of waiting) answer()
  waiting = []
}

/**
 * The session record's words for this conversation, if they are newer than what the project's file says about it:
 * its draft, or when it was emptied (`savedRevision`, "clear:<ms>"). Without the file's answer (`undefined`) nothing
 * is known to be older, and nothing comes back.
 */
export async function readRecoveredSessionDraft(input: {
  workspaceId: string
  conversationId: string
  savedUpdatedAt: string | null
  savedRevision: string | null | undefined
}): Promise<CodevalancheSessionDraft | null> {
  if (!answered) await new Promise<void>((resolve) => { waiting.push(resolve) })
  if (!words || words.workspaceId !== input.workspaceId || words.conversationId !== input.conversationId) return null
  if (input.savedRevision === undefined) return null
  const typedAt = Date.parse(words.draft.updatedAt)
  const savedAt = input.savedUpdatedAt === null ? Number(/^clear:(\d+)$/u.exec(input.savedRevision ?? "")?.[1] ?? 0) : Date.parse(input.savedUpdatedAt)
  return typedAt > savedAt ? words.draft : null
}

/** Test seam: a page loads this module once. */
export function resetRecoveredSessionDraftForTests(): void {
  words = null
  answered = false
  waiting = []
}
