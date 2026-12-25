import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import {
  CODEVALANCHE_PROFILE_DEFAULT_IDENTITY,
  normalizeCodevalancheProfileIdentity,
  type CodevalancheProfileIdentity,
} from "./codevalancheProfileSettingsModel.ts"

/* ------------------------------------------------------------------ *
 * The rules of Settings -> Profile's editor: the draft, Save, the photo.
 * ------------------------------------------------------------------ */

/**
 * Viewing and editing are two states, never one.
 *
 * The defect this prevents: a name field bound straight to storage, where every
 * keystroke is a commit. Backspacing through a name then navigating away leaves
 * the user called "C", and there is no cancel because there was never a draft.
 * `stored` only ever changes in `commitCodevalancheProfileEdit`.
 */
type CodevalancheProfileEditState = {
  readonly editing: boolean
  readonly stored: CodevalancheProfileIdentity
  /** Raw in-progress text. Normalized at commit, not per keystroke. */
  readonly draft: CodevalancheProfileIdentity
  readonly dirty: boolean
  readonly canCommit: boolean
}

function withDraftFlags(
  editing: boolean,
  stored: CodevalancheProfileIdentity,
  draft: CodevalancheProfileIdentity,
): CodevalancheProfileEditState {
  const normalized = normalizeCodevalancheProfileIdentity(draft)
  const dirty =
    normalized.displayName !== stored.displayName
    || normalized.handle !== stored.handle
    || normalized.avatarInitials !== stored.avatarInitials
    || normalized.avatarImageDataUrl !== stored.avatarImageDataUrl
    || normalized.avatarColorToken !== stored.avatarColorToken
    || normalized.avatarUsesInitials !== stored.avatarUsesInitials
  return { editing, stored, draft, dirty, canCommit: editing && dirty }
}

function createCodevalancheProfileEditState(
  stored?: Partial<CodevalancheProfileIdentity> | null,
): CodevalancheProfileEditState {
  const identity = normalizeCodevalancheProfileIdentity(stored ?? CODEVALANCHE_PROFILE_DEFAULT_IDENTITY)
  return withDraftFlags(false, identity, identity)
}

function beginCodevalancheProfileEdit(state: CodevalancheProfileEditState): CodevalancheProfileEditState {
  return withDraftFlags(true, state.stored, state.stored)
}

function editCodevalancheProfileDraft(
  state: CodevalancheProfileEditState,
  patch: Partial<CodevalancheProfileIdentity>,
): CodevalancheProfileEditState {
  return withDraftFlags(state.editing, state.stored, { ...state.draft, ...patch })
}

function cancelCodevalancheProfileEdit(state: CodevalancheProfileEditState): CodevalancheProfileEditState {
  return withDraftFlags(false, state.stored, state.stored)
}

function commitCodevalancheProfileEdit(state: CodevalancheProfileEditState): CodevalancheProfileEditState {
  const next = normalizeCodevalancheProfileIdentity(state.draft)
  return withDraftFlags(false, next, next)
}

const CODEVALANCHE_PROFILE_AVATAR_FILE_MAX_BYTES = 750_000

const CODEVALANCHE_PROFILE_AVATAR_FILE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
])

export function validateCodevalancheProfileAvatarFile(
  file: { readonly type: string; readonly size: number },
): string | null {
  if (!CODEVALANCHE_PROFILE_AVATAR_FILE_TYPES.has(file.type)) {
    return studioT("studio.profile.avatarTypeUnsupported")
  }
  if (!Number.isFinite(file.size) || file.size < 0 || file.size > CODEVALANCHE_PROFILE_AVATAR_FILE_MAX_BYTES) {
    return studioT("studio.profile.avatarTooLarge")
  }
  return null
}

type CodevalancheProfileScopedEditState = {
  readonly scopeKey: string
  readonly editState: CodevalancheProfileEditState
  readonly avatarError: string | null
  /** Changing the key remounts the file input, clearing its browser-owned value. */
  readonly fileInputRevision: number
  /** The chosen photo still being read; null once it was used, replaced, removed or given up. */
  readonly avatarReadId?: number | null
  /** The last Save was refused by the settings writer; the editor is open again. */
  readonly saveFailed?: boolean
}

type CodevalancheProfileAvatarReadGuard = { readonly scopeKey: string; readonly avatarReadId: number }

function codevalancheProfileAvatarReadIsCurrent(
  state: CodevalancheProfileScopedEditState,
  guard: CodevalancheProfileAvatarReadGuard | undefined,
): boolean {
  return guard === undefined
    || (guard.scopeKey === state.scopeKey && guard.avatarReadId === state.avatarReadId)
}

function codevalancheProfileScopeKey(identity: Partial<CodevalancheProfileIdentity> | null | undefined): string {
  return typeof identity?.scopeKey === "string" && identity.scopeKey.trim()
    ? identity.scopeKey.trim()
    : "signed-out"
}

export function createCodevalancheProfileScopedEditState(
  identity?: Partial<CodevalancheProfileIdentity> | null,
): CodevalancheProfileScopedEditState {
  return {
    scopeKey: codevalancheProfileScopeKey(identity),
    editState: createCodevalancheProfileEditState(identity),
    avatarError: null,
    fileInputRevision: 0,
  }
}

export function beginCodevalancheProfileScopedEdit(
  state: CodevalancheProfileScopedEditState,
): CodevalancheProfileScopedEditState {
  return {
    ...state,
    editState: beginCodevalancheProfileEdit(state.editState),
    avatarError: null,
    avatarReadId: null,
    saveFailed: false,
  }
}

export function editCodevalancheProfileScopedDraft(
  state: CodevalancheProfileScopedEditState,
  patch: Partial<CodevalancheProfileIdentity>,
): CodevalancheProfileScopedEditState {
  return { ...state, editState: editCodevalancheProfileDraft(state.editState, patch) }
}

/** A photo was chosen and is being read: the last valid choice wins, whatever order the files arrive in. */
export function beginCodevalancheProfileAvatarRead(
  state: CodevalancheProfileScopedEditState,
  guard: CodevalancheProfileAvatarReadGuard,
): CodevalancheProfileScopedEditState {
  if (state.scopeKey !== guard.scopeKey || !state.editState.editing) return state
  return { ...state, avatarError: null, avatarReadId: guard.avatarReadId }
}

/** Back to initials, also for a photo that was chosen but is still being read. */
export function removeCodevalancheProfileAvatarImage(
  state: CodevalancheProfileScopedEditState,
): CodevalancheProfileScopedEditState {
  return {
    ...editCodevalancheProfileScopedDraft(state, { avatarImageDataUrl: "", avatarUsesInitials: true }),
    avatarReadId: null,
  }
}

/** Without a guard the file was refused before it was read, so a photo chosen earlier is still on its way. */
export function reportCodevalancheProfileAvatarError(
  state: CodevalancheProfileScopedEditState,
  message: string,
  guard?: CodevalancheProfileAvatarReadGuard,
): CodevalancheProfileScopedEditState {
  if (!codevalancheProfileAvatarReadIsCurrent(state, guard)) return state
  return {
    ...state,
    avatarError: message,
    ...(guard ? { avatarReadId: null } : {}),
  }
}

export function acceptCodevalancheProfileAvatarImage(
  state: CodevalancheProfileScopedEditState,
  imageDataUrl: string,
  guard?: CodevalancheProfileAvatarReadGuard,
): CodevalancheProfileScopedEditState {
  if (!codevalancheProfileAvatarReadIsCurrent(state, guard)) return state
  return {
    ...state,
    editState: editCodevalancheProfileDraft(state.editState, {
      avatarImageDataUrl: imageDataUrl,
      avatarUsesInitials: false,
    }),
    // An error shown by now is about a file chosen after this one, so it stays.
    avatarReadId: null,
  }
}

export function cancelCodevalancheProfileScopedEdit(
  state: CodevalancheProfileScopedEditState,
): CodevalancheProfileScopedEditState {
  return {
    ...state,
    editState: cancelCodevalancheProfileEdit(state.editState),
    avatarError: null,
    avatarReadId: null,
    saveFailed: false,
    fileInputRevision: state.fileInputRevision + 1,
  }
}

export function commitCodevalancheProfileScopedEdit(
  state: CodevalancheProfileScopedEditState,
): CodevalancheProfileScopedEditState {
  return {
    ...state,
    editState: commitCodevalancheProfileEdit(state.editState),
    avatarError: null,
    avatarReadId: null,
    saveFailed: false,
    fileInputRevision: state.fileInputRevision + 1,
  }
}

/**
 * The settings writer refused the Save (busy, or storage not writable). The
 * header must not keep showing a name that was never stored: go back to the
 * editor as it was before Save, with the typed draft, and say it was not
 * saved. If the user is already typing again, the newer text stays: it began
 * from the draft that was refused. Cancel returns to `identity`, what the
 * settings really hold. A refusal that arrives after the profile switched
 * accounts changes nothing.
 */
export function restoreCodevalancheProfileScopedEditAfterFailedSave(
  beforeCommit: CodevalancheProfileScopedEditState,
  current: CodevalancheProfileScopedEditState,
  identity?: Partial<CodevalancheProfileIdentity> | null,
): CodevalancheProfileScopedEditState {
  if (current.scopeKey !== beforeCommit.scopeKey) return current
  const stored = identity && codevalancheProfileScopeKey(identity) === current.scopeKey
    ? normalizeCodevalancheProfileIdentity(identity)
    : beforeCommit.editState.stored
  if (current.editState.editing) {
    return { ...current, editState: withDraftFlags(true, stored, current.editState.draft), saveFailed: true }
  }
  return {
    ...beforeCommit,
    editState: withDraftFlags(true, stored, beforeCommit.editState.draft),
    avatarReadId: null,
    saveFailed: true,
    fileInputRevision: current.fileInputRevision + 1,
  }
}

export function synchronizeCodevalancheProfileEditScope(
  state: CodevalancheProfileScopedEditState,
  identity: Partial<CodevalancheProfileIdentity> | null | undefined,
): CodevalancheProfileScopedEditState {
  const scopeKey = codevalancheProfileScopeKey(identity)
  if (scopeKey !== state.scopeKey) {
    return {
      ...createCodevalancheProfileScopedEditState(identity),
      fileInputRevision: state.fileInputRevision + 1,
    }
  }
  // Mid-edit only what Cancel returns to follows the settings, never the text.
  if (state.editState.editing) {
    return { ...state, editState: withDraftFlags(true, createCodevalancheProfileEditState(identity).stored, state.editState.draft) }
  }
  return { ...state, editState: createCodevalancheProfileEditState(identity) }
}
