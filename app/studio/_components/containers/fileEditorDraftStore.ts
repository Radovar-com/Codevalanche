// Durable dirty-buffer drafts for the file editor, stored per
// workspace+path in web storage so an unsaved buffer survives reloads and
// recoverable crashes. Pure functions over an injectable Storage-like
// object; the reducer decides what a restored draft means (clean restore
// vs typed conflict) - this module never touches editor state.

export type CodevalancheStudioEditorDraftStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

export type CodevalancheStudioEditorDraftId = {
  workspaceId: string
  path: string
}

export type CodevalancheStudioEditorDraft = {
  version: 1
  content: string
  baseline: string
  savedAt: string
}

// Web storage quotas are ~5MB per origin; one draft (content + its baseline)
// stays well under that and oversized drafts are refused truthfully rather
// than silently truncated.
export const CODEVALANCHE_EDITOR_DRAFT_MAX_BYTES = 900_000

export function codevalancheStudioEditorDraftKey(id: CodevalancheStudioEditorDraftId) {
  return `codevalanche:editor-draft:v1:${id.workspaceId}:${id.path}`
}

export function saveCodevalancheStudioEditorDraft(
  storage: CodevalancheStudioEditorDraftStorage,
  id: CodevalancheStudioEditorDraftId,
  draft: { content: string; baseline: string; savedAt: string },
): boolean {
  const payload: CodevalancheStudioEditorDraft = {
    version: 1,
    content: draft.content,
    baseline: draft.baseline,
    savedAt: draft.savedAt,
  }
  const serialized = JSON.stringify(payload)
  if (serializedUtf8Bytes(serialized) > CODEVALANCHE_EDITOR_DRAFT_MAX_BYTES) return false
  try {
    storage.setItem(codevalancheStudioEditorDraftKey(id), serialized)
    return true
  } catch {
    // Quota exceeded or storage unavailable: the draft simply isn't durable.
    return false
  }
}

export function loadCodevalancheStudioEditorDraft(
  storage: CodevalancheStudioEditorDraftStorage,
  id: CodevalancheStudioEditorDraftId,
): CodevalancheStudioEditorDraft | null {
  let raw: string | null
  try {
    raw = storage.getItem(codevalancheStudioEditorDraftKey(id))
  } catch {
    return null
  }
  if (!raw) return null
  if (serializedUtf8Bytes(raw) > CODEVALANCHE_EDITOR_DRAFT_MAX_BYTES) return null
  try {
    const parsed = JSON.parse(raw)
    if (
      parsed?.version !== 1
      || typeof parsed.content !== "string"
      || typeof parsed.baseline !== "string"
      || typeof parsed.savedAt !== "string"
      || !Number.isFinite(Date.parse(parsed.savedAt))
    ) {
      return null
    }
    return {
      version: 1,
      content: parsed.content,
      baseline: parsed.baseline,
      savedAt: parsed.savedAt,
    }
  } catch {
    return null
  }
}

function serializedUtf8Bytes(value: string) {
  return new TextEncoder().encode(value).byteLength
}

export function clearCodevalancheStudioEditorDraft(
  storage: CodevalancheStudioEditorDraftStorage,
  id: CodevalancheStudioEditorDraftId,
) {
  try {
    storage.removeItem(codevalancheStudioEditorDraftKey(id))
  } catch {
    // Nothing to clear when storage is unavailable.
  }
}
