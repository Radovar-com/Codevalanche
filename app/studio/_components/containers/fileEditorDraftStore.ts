// Durable dirty-buffer drafts for the file editor, stored per
// workspace+root+path in web storage so an unsaved buffer survives reloads and
// recoverable crashes. Pure functions over an injectable Storage-like
// object plus the hold one editor has on them; the reducer decides what a restored draft means (clean restore
// vs typed conflict) - this module never touches editor state.

import { newPageRequestId } from "../../../../lib/desktop/codevalanchePageRequestId.ts"

export type CodevalancheStudioEditorDraftStorage = {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
  removeItem: (key: string) => void
}

export type CodevalancheStudioEditorDraftId = {
  workspaceId: string
  path: string
  /** The conversation whose agent copy holds the file; null for the project folder. */
  agentCopy: string | null
}

type CodevalancheStudioEditorDraft = {
  version: 1
  /** Absent in drafts written before 1.1.90.6, which did not say whose file they changed. */
  root?: "project" | "copy"
  content: string
  baseline: string
  savedAt: string
  /** The editor that wrote it; absent in drafts written before 1.1.90.6. */
  editor?: string
  /** The writer held a browser lock while persisting this edit. */
  guarded?: true
}

type EditorDraftText = {
  content: string
  baseline: string
  savedAt: string
  /** An offered draft nobody has settled yet is stored the way it was found, without a root. */
  unsure?: boolean
}

/** The editor, and the draft its buffer was restored from. */
type EditorHold = { editor: string; guarded?: boolean; restored: { key: string; draft: CodevalancheStudioEditorDraft } | null }

// Web storage quotas are ~5MB per origin; one draft (content + its baseline)
// stays well under that and oversized drafts are refused truthfully rather
// than silently truncated. The limit is per draft, not per key.
const CODEVALANCHE_EDITOR_DRAFT_MAX_BYTES = 900_000

export function codevalancheStudioEditorDraftPrefixes(workspaceId: string) {
  return {
    project: `codevalanche:editor-draft:v1:${workspaceId}:`,
    copies: `codevalanche:editor-draft:copy:v1:${workspaceId}:`,
  }
}

function codevalancheStudioEditorDraftKey(id: CodevalancheStudioEditorDraftId) {
  return id.agentCopy === null
    ? `${codevalancheStudioEditorDraftPrefixes(id.workspaceId).project}${id.path}`
    : `${codevalancheStudioEditorDraftPrefixes(id.workspaceId).copies}${encodeURIComponent(id.agentCopy)}:${id.path}`
}

function draftIdentity(key: string, draft: CodevalancheStudioEditorDraft) {
  return JSON.stringify([key, draft.editor ?? null, draft.savedAt])
}

// A reload gets a fresh editor. Remember which draft this page wrote, but
// never use the hint as ownership: a new page can inherit session storage.
function pageDraftHint(key: string) {
  return `codevalanche:editor-hint:${key}`
}

// A failed hint write must not leave a stale owner selected in this document.
// Keep only ids here. The actual draft is always in durable storage.
const pendingHints = new Map<string, string | null>()

function pageDraft(key: string, drafts: CodevalancheStudioEditorDraft[]) {
  try {
    const editor = pendingHints.has(key) ? pendingHints.get(key) : window.sessionStorage.getItem(pageDraftHint(key))
    // Saving or discarding here should not import another open page's edits.
    if (editor === "settled") return undefined
    if (editor) return drafts.find((draft) => draft.editor === editor)
  } catch {
    // A missing hint can only offer text. Ownership still needs a lock check.
    return drafts[0]
  }
  return drafts[0]
}

function rememberPageDraft(key: string, editor: string | null) {
  try {
    const hint = pageDraftHint(key)
    if (editor) window.sessionStorage.setItem(hint, editor)
    else window.sessionStorage.removeItem(hint)
    pendingHints.delete(key)
  } catch {
    if (typeof window !== "undefined") pendingHints.set(key, editor)
  }
}

function parseDraft(value: unknown): CodevalancheStudioEditorDraft | null {
  const parsed = value as Partial<CodevalancheStudioEditorDraft> | null
  if (
    parsed?.version !== 1
    || typeof parsed.content !== "string"
    || typeof parsed.baseline !== "string"
    || typeof parsed.savedAt !== "string"
    || !Number.isFinite(Date.parse(parsed.savedAt))
  ) {
    return null
  }
  const draft: CodevalancheStudioEditorDraft = {
    version: 1,
    ...(parsed.root === "project" || parsed.root === "copy" ? { root: parsed.root } : {}),
    content: parsed.content,
    baseline: parsed.baseline,
    savedAt: parsed.savedAt,
    ...(typeof parsed.editor === "string" ? { editor: parsed.editor } : {}),
    ...(parsed.guarded === true ? { guarded: true } : {}),
  }
  return serializedUtf8Bytes(JSON.stringify(draft)) > CODEVALANCHE_EDITOR_DRAFT_MAX_BYTES ? null : draft
}

/** Every draft under the key, newest first. Throws only what the storage throws. */
function readDrafts(storage: CodevalancheStudioEditorDraftStorage, key: string): CodevalancheStudioEditorDraft[] {
  const raw = storage.getItem(key)
  if (!raw) return []
  let stored: { others?: unknown } | null
  try {
    stored = JSON.parse(raw)
  } catch {
    return []
  }
  const others = Array.isArray(stored?.others) ? stored.others : []
  return [stored, ...others]
    .map(parseDraft)
    .filter((draft): draft is CodevalancheStudioEditorDraft => draft !== null)
    .sort((left, right) => Date.parse(right.savedAt) - Date.parse(left.savedAt))
}

// The newest draft stays at the top level, where every earlier reader looks.
function serializeDrafts([newest, ...others]: CodevalancheStudioEditorDraft[]) {
  return JSON.stringify(others.length > 0 ? { ...newest, others } : newest)
}

function belongsTo(owner: EditorHold, key: string, draft: CodevalancheStudioEditorDraft) {
  return draft.editor === owner.editor
    || (owner.restored?.key === key && draftIdentity(key, draft) === draftIdentity(key, owner.restored.draft))
}

function saveEditorDraft(
  storage: CodevalancheStudioEditorDraftStorage,
  id: CodevalancheStudioEditorDraftId,
  owner: EditorHold,
  draft: EditorDraftText,
): boolean {
  const own: CodevalancheStudioEditorDraft = {
    version: 1,
    ...(draft.unsure ? {} : { root: id.agentCopy === null ? "project" as const : "copy" as const }),
    content: draft.content,
    baseline: draft.baseline,
    savedAt: draft.savedAt,
    editor: owner.editor,
    ...(owner.guarded ? { guarded: true } : {}),
  }
  if (serializedUtf8Bytes(JSON.stringify(own)) > CODEVALANCHE_EDITOR_DRAFT_MAX_BYTES) return false
  const key = codevalancheStudioEditorDraftKey(id)
  try {
    const others = readDrafts(storage, key).filter((stored) => !belongsTo(owner, key, stored))
    storage.setItem(key, serializeDrafts([own, ...others]))
    rememberPageDraft(key, owner.editor)
    return true
  } catch {
    // Quota exceeded or storage unavailable: the draft simply isn't durable.
    return false
  }
}

function holdsDraft(storage: CodevalancheStudioEditorDraftStorage, key: string, owner: EditorHold) {
  try {
    return readDrafts(storage, key).some((draft) => belongsTo(owner, key, draft))
  } catch {
    // An unreadable storage holds nothing; the write that follows reports it.
    return false
  }
}

function clearEditorDraft(storage: CodevalancheStudioEditorDraftStorage, key: string, owner: EditorHold) {
  try {
    const stored = readDrafts(storage, key)
    const others = stored.filter((draft) => !belongsTo(owner, key, draft))
    if (others.length === stored.length) return true
    if (others.length > 0) storage.setItem(key, serializeDrafts(others))
    else {
      try {
        storage.removeItem(key)
      } catch {
        // Some storage providers still accept a replacement. Empty is the
        // same as absent to both the current reader and earlier versions.
        storage.setItem(key, "")
      }
    }
    rememberPageDraft(key, others.length ? "settled" : null)
    return true
  } catch {
    // Keep the hold and the visible buffer so a person can retry.
    return false
  }
}

/**
 * The draft to put back when the file of `id` opens, and where it is stored:
 * this editor's own, then this page's last edit, else the newest one.
 *
 * `sure` is true when the draft was written in this same root. Otherwise it may
 * belong to a file of the same name elsewhere, so the editor only offers it:
 * - a draft from before the root was recorded, in the project or in any copy;
 * - a draft of the open conversation's own copy, once that copy is gone.
 */
function findEditorDraft(
  storage: CodevalancheStudioEditorDraftStorage,
  id: CodevalancheStudioEditorDraftId,
  conversationId: string | null,
  editor: string,
): { draft: CodevalancheStudioEditorDraft; source: CodevalancheStudioEditorDraftId; sure: boolean } | null {
  try {
    const key = codevalancheStudioEditorDraftKey(id)
    const drafts = readDrafts(storage, key)
    const own = drafts.find((draft) => draft.editor === editor) ?? pageDraft(key, drafts)
    if (own) return { draft: own, source: id, sure: own.root !== undefined }
    const source = { ...id, agentCopy: id.agentCopy === null ? conversationId : null }
    if (source.agentCopy === id.agentCopy) return null
    // A copy never takes the project folder's own draft.
    const other = readDrafts(storage, codevalancheStudioEditorDraftKey(source))
      .find((draft) => source.agentCopy !== null || !draft.root)
    return other ? { draft: other, source, sure: false } : null
  } catch {
    return null
  }
}

function serializedUtf8Bytes(value: string) {
  return new TextEncoder().encode(value).byteLength
}

async function wasReleased(name: string) {
  try {
    const locks = window.navigator?.locks
    if (!locks) return false
    const { held, pending } = await locks.query()
    if (!held || !pending) return false
    return ![...held, ...pending].some(item => item.name === name)
  } catch {
    // Without evidence of release keep the source draft beside this edit.
    return false
  }
}

/** Protect an unsaved buffer across a browser navigation. */
export function watchEditorNavigation(flush: () => void) {
  const handleBeforeUnload = (event: BeforeUnloadEvent) => {
    event.preventDefault()
    event.returnValue = ""
  }
  // A real navigation does not run React's unmount cleanup. Flush the last
  // pending change only once the page actually leaves, after any prompt.
  window.addEventListener("beforeunload", handleBeforeUnload)
  window.addEventListener("pagehide", flush)
  return () => {
    window.removeEventListener("beforeunload", handleBeforeUnload)
    window.removeEventListener("pagehide", flush)
  }
}

/** A pending edit has one outcome, even when both navigation and cleanup run. */
export function scheduleEditorDraft(write: () => void) {
  let pending = true
  const timer = setTimeout(flush, 400)
  function cancel() {
    pending = false
    clearTimeout(timer)
  }
  function flush() {
    if (!pending) return
    cancel()
    write()
  }
  return { cancel, flush, isPending: () => pending }
}

/**
 * One editor's hold on the drafts of the files it shows. Two windows can have
 * the same file open: this editor replaces and removes only its own draft and
 * the one its buffer was restored from, never the draft of the other window.
 */
export function createCodevalancheStudioEditorDrafts() {
  const editor = newPageRequestId()
  const lockName = (id: string) => "codevalanche:file-editor:" + id
  let guarded = false
  let borrowed: EditorHold["restored"] = null
  let offered: EditorHold["restored"] = null
  let restored: EditorHold["restored"] = null
  return {
    observe() {
      let stopped = false
      let release: (() => void) | undefined
      async function hold() {
        try {
          await window.navigator?.locks?.request(lockName(editor), () => {
            if (stopped) return
            guarded = true
            return new Promise<void>((resolve) => { release = resolve })
          })
        } catch {
          // A blocked or rejected lock request cannot vouch for later edits.
          if (!stopped) guarded = false
        }
      }
      void hold()
      return () => { stopped = true; guarded = false; release?.() }
    },
    find(
      storage: CodevalancheStudioEditorDraftStorage,
      id: CodevalancheStudioEditorDraftId,
      conversationId: string | null,
    ) {
      const found = findEditorDraft(storage, id, conversationId, editor)
      borrowed = restored = null
      offered = found && { key: codevalancheStudioEditorDraftKey(found.source), draft: found.draft }
      return found
    },
    /**
     * The buffer is unsaved and shows `content`. A restore is refused over text
     * being typed, so the offered draft is this editor's only once it is on screen.
     */
    showing(content: string) {
      if (offered?.draft.content !== content) return
      const source = offered
      offered = null
      const previous = source.draft.editor
      if (!previous || previous === editor) {
        restored = source
        return
      }
      // An inherited hint identifies the words to show, not a transfer.
      // Keep every write beside the source until the owner is known gone.
      borrowed = source
      if (!source.draft.guarded) return
      void wasReleased(lockName(previous)).then((released) => {
        if (!released || borrowed !== source) return
        restored = source
        borrowed = null
      })
    },
    save(
      storage: CodevalancheStudioEditorDraftStorage,
      id: CodevalancheStudioEditorDraftId,
      draft: EditorDraftText,
    ) {
      return saveEditorDraft(storage, id, { editor, guarded, restored }, draft)
    },
    /** The buffer is settled: its draft goes, here and where it was restored from. */
    clear(storage: CodevalancheStudioEditorDraftStorage, id: CodevalancheStudioEditorDraftId) {
      const key = codevalancheStudioEditorDraftKey(id)
      const owner = { editor, restored }
      if (!clearEditorDraft(storage, key, owner)) return false
      if (restored && restored.key !== key && !clearEditorDraft(storage, restored.key, owner)) return false
      if (borrowed) rememberPageDraft(key, "settled")
      borrowed = restored = null
      return true
    },
    /**
     * Another window that restored this editor's draft may replace or drop it
     * while the text is still unsaved here: `onLost` writes it back beside theirs.
     */
    watch(storage: CodevalancheStudioEditorDraftStorage, id: CodevalancheStudioEditorDraftId, onLost: () => void) {
      const key = codevalancheStudioEditorDraftKey(id)
      const onStorage = (event: StorageEvent) => {
        if (event.key !== null && event.key !== key) return
        if (!holdsDraft(storage, key, { editor, restored })) onLost()
      }
      window.addEventListener("storage", onStorage)
      return () => window.removeEventListener("storage", onStorage)
    },
  }
}
