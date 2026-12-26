import { markLocalFallback } from "../../../../lib/client-runtime/codevalancheLocalFallback.ts"
import type { StudioChatComposerDraft } from "./studioComposerDraftStorage.ts"
import type { CodevalancheAgentDefaultChoice, CodevalancheModelChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import type { StudioChatPromptDraft } from "../../_state/studioReducer.ts"
import { readCodevalancheRunModelChoice, serializeCodevalancheRunModelChoice } from "../../../../lib/ai/codevalancheAgentDefaultChoice.ts"
import { isCodevalancheAgentDefaultRunChoice, readCodevalancheAgentDefaultRunSelection } from "../../../../lib/agent/codevalancheAgentRunSelection.ts"
import { isCodevalancheHarnessDefaultModelId } from "../../../../lib/ai/codevalancheHarnessDefaultModel.ts"
import { StudioContainerError } from "./studioContainerErrors.ts"
import { serializeStoredAttachment } from "./studioComposerDraftAttachmentStorage.ts"
import { readRenamedWebStorageValue, resolveCodevalancheLegacyWebStorageKey } from "../../../../lib/ui/codevalancheRenamedWebStorage.ts"

const hasRetiredModel = (value: unknown) => typeof value === "string" && isCodevalancheHarnessDefaultModelId(value)
const selectionFields = ["modelId", "modelChoice", "selectedModelId"] as const
type SelectionField = typeof selectionFields[number]
type InertSelectionState = "legacy_unresolved" | "invalid_selection"
type InertSelection = { selectionState: InertSelectionState; unresolvedSelection: Record<string, unknown>; unresolvedSelectionOwnKeys: SelectionField[] }

function hasInertSelection(value: object): boolean {
  return "selectionState" in value || "unresolvedSelection" in value || "unresolvedSelectionOwnKeys" in value
}

/** Presence is data too: JSON must not turn an own-undefined conflict into absence. */
function preserveInertSelection(value: Record<string, unknown>, selectionState: InertSelectionState): InertSelection {
  const nested = value.unresolvedSelection && typeof value.unresolvedSelection === "object" && !Array.isArray(value.unresolvedSelection)
    ? value.unresolvedSelection as Record<string, unknown> : {}
  const unresolvedSelection = structuredClone(nested)
  const declared = Array.isArray(value.unresolvedSelectionOwnKeys) ? value.unresolvedSelectionOwnKeys : []
  const unresolvedSelectionOwnKeys = selectionFields.filter(key => Object.hasOwn(value, key) || Object.hasOwn(nested, key) || declared.includes(key))
  for (const key of unresolvedSelectionOwnKeys) {
    if (Object.hasOwn(nested, key)) unresolvedSelection[key] = structuredClone(nested[key])
    else unresolvedSelection[key] = structuredClone(value[key])
  }
  return { selectionState, unresolvedSelection, unresolvedSelectionOwnKeys }
}

function withoutSelectionFields(value: Record<string, unknown>) {
  const content = { ...value }
  for (const key of [...selectionFields, "selectionState", "unresolvedSelection", "unresolvedSelectionOwnKeys"]) delete content[key]
  return content
}

type ExactSelection = { modelId: string; modelChoice?: CodevalancheModelChoice }
type RunDraft<T> = T | (Omit<T, "modelId" | "modelChoice"> & { modelId?: never; modelChoice: CodevalancheAgentDefaultChoice })
type RunDraftRead<T> = { kind: "resolved"; draft: RunDraft<T> }
  | { kind: InertSelectionState; draft: Omit<T, "modelId" | "modelChoice"> & Record<string, unknown> & InertSelection }
export type StudioChatComposerRunDraft = RunDraft<StudioChatComposerDraft>
export type StudioChatRunPromptDraft = RunDraft<StudioChatPromptDraft> & {
  /** Ephemeral hint for the immediately following hands-free run. Never restore from storage. */
  playbackPlace?: import("../../../../lib/contracts/voice/codevalancheVoiceReplyContract.ts").VoicePlaybackPlace
}

/** Reuse the incumbent content codec; an unresolved selection never erases words or files. */
export function normalizeComposerRunDraft<T extends ExactSelection>(value: unknown, normalizeContent: (value: unknown) => T | null): RunDraftRead<T> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  const normalized = normalizeContent(withoutSelectionFields(raw))
  if (!normalized) return null
  const { modelId: _legacyModelId, modelChoice: _legacyChoice, ...content } = normalized
  if (hasInertSelection(raw)) {
    const inert = preserveInertSelection(raw, raw.selectionState === "legacy_unresolved" ? "legacy_unresolved" : "invalid_selection")
    return { kind: inert.selectionState, draft: { ...content, ...structuredClone(inert.unresolvedSelection), ...inert } }
  }
  const candidate = raw
  const selection = candidate.modelChoice === undefined ? null : readCodevalancheRunModelChoice(candidate.modelChoice)
  if (selection?.kind === "resolved" && isCodevalancheAgentDefaultRunChoice(selection.choice)) {
    try {
      const modelChoice = readCodevalancheAgentDefaultRunSelection(candidate)
      return modelChoice ? { kind: "resolved", draft: { ...content, modelChoice } } : null
    } catch {
      markLocalFallback("draft.selection")
    }
  } else if ((!selection || selection.kind === "resolved") && !hasRetiredModel(candidate.modelId)) {
    const exact = normalizeContent(candidate)
    if (exact) return { kind: "resolved", draft: exact }
  }
  const inert = preserveInertSelection(candidate, selection?.kind === "legacy_unresolved" || hasRetiredModel(candidate.modelId) ? "legacy_unresolved" : "invalid_selection")
  return { kind: inert.selectionState, draft: { ...content, ...structuredClone(inert.unresolvedSelection), ...inert } }
}

/** Canonical writes cannot mint a default from a retired string or a label. */
export function serializeComposerRunDraftForStorage(draft: StudioChatComposerRunDraft) {
  if (hasInertSelection(draft)) throw new StudioContainerError("native_default_attestation_required")
  if (isCodevalancheAgentDefaultRunChoice(draft.modelChoice)) readCodevalancheAgentDefaultRunSelection(draft)
  else if (isCodevalancheHarnessDefaultModelId(draft.modelId)) throw new StudioContainerError("native_default_attestation_required")
  if (draft.modelChoice) serializeCodevalancheRunModelChoice(draft.modelChoice)
  return { ...structuredClone(draft), attachments: draft.attachments
    .filter(attachment => attachment.status === "ready" && attachment.id).map(serializeStoredAttachment) }
}

/** Compatibility writer preserves unsent content without writing an active retired selection. */
export function serializePreservedComposerDraftForStorage(draft: StudioChatComposerDraft) {
  try { return serializeComposerRunDraftForStorage(draft) }
  catch {
    const raw = structuredClone(draft) as unknown as Record<string, unknown>
    const choice = raw.modelChoice ? readCodevalancheRunModelChoice(raw.modelChoice) : null
    const state = hasInertSelection(raw) ? raw.selectionState === "legacy_unresolved" ? "legacy_unresolved" : "invalid_selection"
      : hasRetiredModel(raw.modelId) || choice?.kind === "legacy_unresolved" ? "legacy_unresolved" : "invalid_selection"
    return { ...withoutSelectionFields(raw), attachments: draft.attachments.filter(attachment => attachment.status === "ready" && attachment.id).map(serializeStoredAttachment),
      ...preserveInertSelection(raw, state) }
  }
}

export function describeComposerRunDraftStorageSelection(stored: ReturnType<typeof serializePreservedComposerDraftForStorage>) {
  if ("selectionState" in stored) return { selectionState: stored.selectionState, unresolvedSelection: structuredClone(stored.unresolvedSelection),
    unresolvedSelectionOwnKeys: [...stored.unresolvedSelectionOwnKeys] }
  return isCodevalancheAgentDefaultRunChoice(stored.modelChoice)
    ? { modelChoice: structuredClone(stored.modelChoice) } : { modelId: stored.modelId }
}

export function readCodevalancheStudioComposerRunDraftPersistedDetail(event: Event) {
  const value = (event as CustomEvent<unknown>).detail
  if (!value || typeof value !== "object") return null
  const detail = value as Record<string, unknown>
  if (typeof detail.workspaceId !== "string" || typeof detail.conversationId !== "string") return null
  const scope = { workspaceId: detail.workspaceId, conversationId: detail.conversationId }
  if (hasInertSelection(detail)) return { ...scope, ...preserveInertSelection(detail, detail.selectionState === "legacy_unresolved" ? "legacy_unresolved" : "invalid_selection") }
  if (isCodevalancheAgentDefaultRunChoice(detail.modelChoice)) {
    try { const modelChoice = readCodevalancheAgentDefaultRunSelection(detail); return modelChoice ? { ...scope, modelChoice } : null }
    catch { return null }
  }
  if (typeof detail.modelId !== "string") return null
  return hasRetiredModel(detail.modelId)
    ? { ...scope, selectionState: "legacy_unresolved", unresolvedSelection: { modelId: detail.modelId } }
    : { ...scope, modelId: detail.modelId }
}

/** An exact-only UI must not overwrite or clear an unrepresentable saved selection. */
export function legacyComposerDraftMayReplace(raw: string | null): boolean {
  if (!raw) return true
  try {
    const value = JSON.parse(raw) as Record<string, unknown>
    if (hasInertSelection(value)) return false
    if (hasRetiredModel(value.modelId)) return false
    if (value.modelChoice === undefined) return true
    const choice = readCodevalancheRunModelChoice(value.modelChoice)
    return choice.kind === "resolved" && !isCodevalancheAgentDefaultRunChoice(choice.choice)
  } catch { return false }
}

/**
 * Where the window keeps a chat's unsent words (Maintainer, 25 Nov 2026, drum-25 on 1.1.75 and 1.1.75.1):
 * this window's memory, not a WebView2 store while the page lives (see the reload snapshot below). WebView2 writes both `localStorage` and
 * `sessionStorage` to LevelDB files on disk that keep removed bytes until they compact, so words
 * typed in a chat and then deleted stayed on disk. The durable copy is the project's
 * `studio-ui-state.json`, which Delete chat erases; a restart binds a new loopback origin, so the
 * web stores never carried a draft across restarts anyway.
 */
export function resolveComposerDraftWebStorage(): Storage | null {
  if (typeof window === "undefined") return null
  try {
    // A host without session storage (a test window, a server render) keeps the old place.
    if (!window.sessionStorage) return window.localStorage ?? null
    return composerDraftMemoryStorage()
  } catch {
    markLocalFallback("draft.session")
    return null
  }
}

const COMPOSER_DRAFT_MEMORY_CELL = Symbol.for("codevalanche.studio.composer-draft-memory")

/**
 * Where the drafts wait while the page reloads inside one launch (the guest adoption reload carries the
 * first-run task; the box keeps its attachments): one sessionStorage entry, written only as the page goes
 * away and taken back (and removed) as the next page starts. Words of a chat deleted before that moment
 * are no longer in memory, so they never reach a web store.
 */
const COMPOSER_DRAFT_RELOAD_SNAPSHOT_KEY = "codevalanche-studio:composer-drafts-across-reload"

function clearReloadSnapshot(session: Storage) {
  try {
    session.removeItem(COMPOSER_DRAFT_RELOAD_SNAPSHOT_KEY)
  } catch {
    markLocalFallback("draft.clear")
    // Some hosts allow replacement but deny removal. Consume the old words
    // even there, so clearing the last draft survives the next reload.
    try {
      session.setItem(COMPOSER_DRAFT_RELOAD_SNAPSHOT_KEY, "[]")
    } catch {
      // The copy already read must still reach the live composer.
      markLocalFallback("draft.snapshot")
    }
  }
}

/** One memory map per window, shared by every chunk that bundles this module. */
function composerDraftMemoryMap(): Map<string, string> {
  const cell = globalThis as unknown as Record<symbol, Map<string, string> | undefined>
  const existing = cell[COMPOSER_DRAFT_MEMORY_CELL]
  if (existing) return existing
  const memory = new Map<string, string>()
  cell[COMPOSER_DRAFT_MEMORY_CELL] = memory
  try {
    const session = window.sessionStorage
    const raw = session.getItem(COMPOSER_DRAFT_RELOAD_SNAPSHOT_KEY)
    if (raw !== null) {
      clearReloadSnapshot(session)
      const entries: unknown = JSON.parse(raw)
      if (Array.isArray(entries)) {
        for (const entry of entries) {
          if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") memory.set(entry[0], entry[1])
        }
      }
    }
  } catch {
    markLocalFallback("draft.restore")
  }
  try {
    window.addEventListener?.("pagehide", () => {
      try {
        if (memory.size === 0) clearReloadSnapshot(window.sessionStorage)
        else window.sessionStorage.setItem(COMPOSER_DRAFT_RELOAD_SNAPSHOT_KEY, JSON.stringify([...memory]))
      } catch {
        markLocalFallback("draft.snapshot")
      }
    })
  } catch {
    markLocalFallback("draft.snapshot")
  }
  return memory
}

/** Window memory that, on a miss, moves a draft an older build left in a WebView2 store (words stay readable; they leave the file). */
function composerDraftMemoryStorage(): Storage {
  const memory = composerDraftMemoryMap()
  const olderStores = (): Storage[] => {
    const stores: Storage[] = []
    try { if (window.localStorage) stores.push(window.localStorage) } catch { markLocalFallback("draft.local") }
    try { if (window.sessionStorage) stores.push(window.sessionStorage) } catch { markLocalFallback("draft.session") }
    return stores
  }
  const forgetOlder = (key: string) => {
    for (const store of olderStores()) {
      try { store.removeItem(key) } catch { markLocalFallback("draft.legacy.remove") }
    }
  }
  const moveFromOlder = (key: string): string | null => {
    let found: string | null = null
    for (const store of olderStores()) {
      try { found ??= store.getItem(key) } catch { markLocalFallback("draft.legacy.read") }
    }
    if (found === null) return null
    memory.set(key, found)
    forgetOlder(key)
    return found
  }
  return {
    get length() { return memory.size },
    key: (index: number) => [...memory.keys()][index] ?? null,
    getItem: (key: string) => memory.get(key) ?? moveFromOlder(key),
    setItem: (key: string, value: string) => { memory.set(key, String(value)); forgetOlder(key) },
    removeItem: (key: string) => { memory.delete(key); forgetOlder(key) },
    clear: () => memory.clear(),
  }
}

export function readComposerRunDraftStorage<T>(key: string, normalize: (value: unknown) => T | null) {
  if (typeof window === "undefined") return null
  try { return readRenamedWebStorageValue({ storage: resolveComposerDraftWebStorage(), key, validate: raw => normalize(JSON.parse(raw)) }) }
  catch { return null }
}

export function clearComposerRunDraftStorage(key: string) {
  if (typeof window === "undefined") return
  try {
    const legacyKey = resolveCodevalancheLegacyWebStorageKey(key)
    // Remove only this scoped alias first; failure must not expose its fallback.
    const storage = resolveComposerDraftWebStorage()
    if (legacyKey) storage?.removeItem(legacyKey)
    storage?.removeItem(key)
  } catch {
    markLocalFallback("draft.clear")
  }
}

export function legacyQueuedDraftsMayClear(raw: string | null): boolean {
  if (!raw) return true
  try { const rows: unknown = JSON.parse(raw); return Array.isArray(rows) && rows.every(row => legacyComposerDraftMayReplace(JSON.stringify(row))) }
  catch { return false }
}

export function writeComposerRunDraftStorage(key: string, draft: StudioChatComposerRunDraft, detail: { workspaceId: string; conversationId: string }, eventName: string) {
  const serialized = serializeComposerRunDraftForStorage(draft)
  if (typeof window === "undefined") return
  const storage = resolveComposerDraftWebStorage()
  if (!storage) return
  storage.setItem(key, JSON.stringify(serialized))
  window.dispatchEvent(new CustomEvent(eventName, { detail: { ...detail,
    ...(isCodevalancheAgentDefaultRunChoice(draft.modelChoice) ? { modelChoice: structuredClone(draft.modelChoice) } : { modelId: draft.modelId }) } }))
}
