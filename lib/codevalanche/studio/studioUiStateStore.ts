/**
 * The app-level state of the Studio, for the web preview page (`npm run dev`):
 *
 *   <tenantStorageRoot>/.creator-private/studio-ui-state.json
 *
 * The app itself reads and writes this file, and each project's composer
 * drafts (`<workspaceRoot>/.creator/studio-ui-state.json`), in Rust.
 *
 * Live #80: the app-level document moved into `.creator-private`, a folder
 * the credential authority makes owner-only at boot (`profile_files.rs`); the
 * tenant folder itself stays as it is, because the projects below it are the
 * Codex sandbox's working trees. The old `<tenantStorageRoot>/studio-ui-state.json`
 * is read while the new one does not exist, never written, never deleted.
 *
 * Every write goes through a containment door
 * (`prepareContainedWriteUnderRoot`) and the same atomic
 * publisher, so a junction dropped on the path between resolve and write is
 * refused rather than followed.
 */

import fs from "node:fs/promises"
import path from "node:path"
import { isCodevalancheHarnessDefaultModelId } from "../../ai/codevalancheHarnessDefaultModel.ts"
import {
  assertCodevalancheLegacyModelWrite,
  CodevalancheModelPreferenceWriteError,
  readCodevalancheModelPreferenceLegacyModelId,
  serializeCodevalancheModelPreference,
  type CodevalancheModelPreference,
} from "../../ai/codevalancheModelPreference.ts"

import {
  createEmptyStudioAppUiStateDocument,
  isStudioDurableRendererPreferenceKey,
  isStudioPaneLayoutConversationPreferenceKey,
  normalizeStudioAppUiStateDocument,
  STUDIO_UI_STATE_MAX_COLLAPSED_PROJECTS,
  STUDIO_UI_STATE_MAX_PANE_LAYOUT_ENTRIES,
  STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS,
  STUDIO_UI_STATE_SCHEMA_VERSION,
  type StudioAppUiStateDocument,
  type StudioDurableRendererPreferenceKey,
  type StudioUiModelPreference,
} from "./studioUiStateDocument.ts"
import { writeJsonFileAtomic } from "../workspace/workspaceAtomicWrite.ts"
import { getTenantStorageRoot } from "../workspace/workspaceStoragePaths.ts"
import { prepareContainedWriteUnderRoot } from "../workspace/workspaceStoreFileTree.ts"
import { withCodevalancheWorkspaceMutationLock } from "../workspace/workspaceMutationMutex.ts"
import type { CodevalancheAccountSubject } from "../session/sessionTypes.ts"

const STUDIO_UI_STATE_FILENAME = "studio-ui-state.json"

/** The largest UI-state document this build will read back. */
const STUDIO_UI_STATE_MAX_DOCUMENT_BYTES = 4 * 1024 * 1024

export type StudioUiStateSubject = CodevalancheAccountSubject

/** `TENANT_PRIVATE` in `profile_files.rs`. */
export const STUDIO_TENANT_PRIVATE_DIRECTORY = ".creator-private"

export function getStudioAppUiStatePath(tenantId: string) {
  return path.join(getTenantStorageRoot(tenantId), STUDIO_TENANT_PRIVATE_DIRECTORY, STUDIO_UI_STATE_FILENAME)
}

/** Where builds before live #80 kept it: a read fallback only. */
function getLegacyStudioAppUiStatePath(tenantId: string) {
  return path.join(getTenantStorageRoot(tenantId), STUDIO_UI_STATE_FILENAME)
}

function buildAppUiStateLockKey(tenantId: string) {
  return `studio-ui-state:app:${tenantId.trim()}`
}

const MISSING = Symbol("missing")

async function readBoundedJsonDocument<Missing = null>(
  filePath: string,
  missing: Missing = null as Missing,
): Promise<unknown | null | Missing> {
  let handle: Awaited<ReturnType<typeof fs.open>> | null = null
  try {
    handle = await fs.open(/*turbopackIgnore: true*/ filePath, "r")
    const stats = await handle.stat()
    if (stats.size > STUDIO_UI_STATE_MAX_DOCUMENT_BYTES) return null
    const raw = await handle.readFile({ encoding: "utf8" })
    return JSON.parse(raw) as unknown
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return missing
    if (error instanceof SyntaxError) return null
    throw error
  } finally {
    await handle?.close().catch(() => undefined)
  }
}

/**
 * The app-level document. A document recorded for a DIFFERENT signed-in
 * subject reads as absent: one desktop profile can hold more than one account,
 * and the last model that account used is that account's business.
 */
export async function readStudioAppUiState(
  subject: StudioUiStateSubject,
): Promise<StudioAppUiStateDocument | null> {
  return (await readStudioAppUiStateForMutation(subject))?.document ?? null
}

/** Keep the saved scalar bytes until the locked fresh-write comparison. */
async function readStudioAppUiStateForMutation(subject: StudioUiStateSubject): Promise<{
  document: StudioAppUiStateDocument
  legacyModelId: unknown
} | null> {
  const current = await readBoundedJsonDocument(getStudioAppUiStatePath(subject.tenantId), MISSING)
  const raw = current === MISSING
    ? await readBoundedJsonDocument(getLegacyStudioAppUiStatePath(subject.tenantId))
    : current
  const document = normalizeStudioAppUiStateDocument(raw)
  if (!document) return null
  if (document.tenantId !== subject.tenantId.trim() || document.userId !== subject.userId.trim()) {
    return null
  }
  return {
    document,
    legacyModelId: (raw as { lastModelPreference?: { modelId?: unknown } | null } | null)?.lastModelPreference?.modelId,
  }
}

export type StudioAppUiStatePatch = {
  lastModelPreference?: StudioUiModelPreference | null
  lastModelChoicePreference?: CodevalancheModelPreference | null
  collapsedProjectIds?: string[]
  sidebarCollapsed?: boolean | null
  sidebarOrganizerState?: string | null
  /** Audit UI-04: merged per key; null removes that key. */
  rendererPreferences?: Partial<Record<StudioDurableRendererPreferenceKey, string | null>>
}

/** Rollback dual write: 1.0.1 drops `lastModelChoicePreference`, so an exact choice is mirrored into the legacy field. */
function readStudioLegacyMirrorOfCanonicalPreference(preference: CodevalancheModelPreference | null): StudioUiModelPreference | null {
  const modelId = readCodevalancheModelPreferenceLegacyModelId(preference)
  return modelId ? { modelId, reasoningEffort: preference?.reasoningEffort ?? null } : null
}

function mergeStudioRendererPreferences(
  existing: StudioAppUiStateDocument["rendererPreferences"],
  patch: StudioAppUiStatePatch["rendererPreferences"],
): StudioAppUiStateDocument["rendererPreferences"] {
  if (!patch) return existing
  const next = { ...existing }
  const entries = Object.entries(patch).filter(([key]) => isStudioDurableRendererPreferenceKey(key))
  // Removals first: a renderer that drops its oldest conversation's panes in
  // the same write as it adds the newest always has room for it.
  for (const [key, value] of entries) {
    if (value === null || value === undefined) delete next[key as StudioDurableRendererPreferenceKey]
  }
  let paneLayouts = Object.keys(next).filter(isStudioPaneLayoutConversationPreferenceKey).length
  for (const [key, value] of entries) {
    if (value === null || value === undefined || value.length > STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS) continue
    if (isStudioPaneLayoutConversationPreferenceKey(key) && !Object.hasOwn(next, key)) {
      // Each conversation's panes: bounded here too, whatever the renderer does.
      if (paneLayouts >= STUDIO_UI_STATE_MAX_PANE_LAYOUT_ENTRIES) continue
      paneLayouts += 1
    }
    next[key as StudioDurableRendererPreferenceKey] = value
  }
  return next
}

export async function writeStudioAppUiState(input: {
  subject: StudioUiStateSubject
  patch: StudioAppUiStatePatch
  now?: string
}): Promise<StudioAppUiStateDocument> {
  const tenantId = input.subject.tenantId.trim()
  const userId = input.subject.userId.trim()
  if (!tenantId || !userId) throw new Error("Studio UI state requires a signed-in subject.")
  if (
    input.patch.collapsedProjectIds &&
    input.patch.collapsedProjectIds.length > STUDIO_UI_STATE_MAX_COLLAPSED_PROJECTS
  ) {
    throw new Error("Studio UI state collapsed-project list is too large.")
  }
  return withCodevalancheWorkspaceMutationLock(buildAppUiStateLockKey(tenantId), async () => {
    const stored = await readStudioAppUiStateForMutation({ tenantId, userId })
    const existing = stored?.document
      ?? createEmptyStudioAppUiStateDocument({ tenantId, userId, now: input.now })
    const legacyWrite = input.patch.lastModelPreference !== undefined
    const canonicalWrite = input.patch.lastModelChoicePreference !== undefined
    if (input.patch.lastModelPreference != null && input.patch.lastModelChoicePreference != null) {
      throw new CodevalancheModelPreferenceWriteError("conflicting_model_preferences")
    }
    if (legacyWrite) {
      assertCodevalancheLegacyModelWrite(input.patch.lastModelPreference?.modelId, stored?.legacyModelId)
    }
    const canonicalPreference = input.patch.lastModelChoicePreference == null
      ? null
      : serializeCodevalancheModelPreference(input.patch.lastModelChoicePreference)
    const historicalPreference = existing.lastModelPreference && typeof stored?.legacyModelId === "string"
      && isCodevalancheHarnessDefaultModelId(stored.legacyModelId)
      ? { ...existing.lastModelPreference, modelId: stored.legacyModelId }
      : existing.lastModelPreference
    const next: StudioAppUiStateDocument = {
      ...existing,
      schemaVersion: STUDIO_UI_STATE_SCHEMA_VERSION,
      tenantId,
      userId,
      lastModelPreference: legacyWrite
        ? input.patch.lastModelPreference!
        : canonicalWrite ? readStudioLegacyMirrorOfCanonicalPreference(canonicalPreference)
        : historicalPreference,
      lastModelChoicePreference: canonicalWrite
        ? canonicalPreference
        : legacyWrite ? null
        : existing.lastModelChoicePreference,
      collapsedProjectIds: input.patch.collapsedProjectIds !== undefined
        ? [...new Set(input.patch.collapsedProjectIds.map((id) => id.trim()).filter(Boolean))]
        : existing.collapsedProjectIds,
      sidebarCollapsed: input.patch.sidebarCollapsed !== undefined
        ? input.patch.sidebarCollapsed
        : existing.sidebarCollapsed,
      sidebarOrganizerState: input.patch.sidebarOrganizerState !== undefined
        ? input.patch.sidebarOrganizerState
        : existing.sidebarOrganizerState,
      rendererPreferences: mergeStudioRendererPreferences(existing.rendererPreferences, input.patch.rendererPreferences),
      updatedAt: input.now ?? new Date().toISOString(),
    }
    const tenantRoot = getTenantStorageRoot(tenantId)
    await fs.mkdir(/*turbopackIgnore: true*/ tenantRoot, { recursive: true })
    // Re-check immediately before the write: the lock is acquired between
    // resolving this path and using it.
    const filePath = await prepareContainedWriteUnderRoot({
      containmentRoot: tenantRoot,
      filePath: getStudioAppUiStatePath(tenantId),
      refusalLabel: "Studio UI state",
      createParentDirectory: true,
    })
    await writeJsonFileAtomic(filePath, next)
    return next
  })
}
