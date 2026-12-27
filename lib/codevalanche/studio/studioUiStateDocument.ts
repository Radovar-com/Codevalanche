import {
  NativeAppState, NativeDrafts, maxCollapsedProjects, maxConversationDrafts,
  maxSidebarCharacters, maxRendererPreferenceUnits,
} from "../../generated/contracts/workspace-routes/studio-configuration.ts"
import { DRAFT_FILE_ID_UTF16, DRAFT_FILE_NAME_UTF16, MAX_DRAFT_FILES } from "../../generated/contracts/wire-constants/wire-constants.ts"
import { CodevalancheComposerExecutionContextSchema } from "../workspace/workspaceExecutionContextSchema.ts"
/**
 * The durable shape of Codevalanche Studio's renderer state.
 *
 * WHY THIS EXISTS (measured, 2026-09-04/05). The Tauri shell then bound a NEW
 * random loopback origin on every boot. A browser origin owns its own
 * `localStorage`, so every restart handed the renderer an EMPTY store: the
 * composer draft, the app-wide "last model used anywhere" fallback and the
 * collapsed-project set were gone, and a New task opened on a hard default
 * instead of the model the user was working with. The state moved to the
 * server. The Studio now has one origin per installation
 * (`desktop/src-tauri/src/proxy/origin.rs`, #30); it changes only when the
 * recorded address is busy (rehomed) or the profile is reset, and this
 * document is what survives those changes; `localStorage` is a cache.
 *
 * This module is the pure half: schemas, tolerant normalizers, caps and the
 * fallback ORDER. It imports nothing from `node:` so the client can share the
 * exact rules the store enforces.
 */

import { z } from "zod"
import { CodevalancheAgentDefaultChoiceSchema } from "../workspace/codevalancheModelChoiceSchema.ts"
import { CodevalancheModelPreferenceSchema } from "../../ai/codevalancheModelPreference.ts"

export const STUDIO_UI_STATE_SCHEMA_VERSION = 1

/**
 * Caps. A durable store that grows without a bound is a durability bug of its
 * own: it is read on every studio mount. Each cap refuses rather than silently
 * truncating, so a refusal is visible at the route instead of arriving as
 * quietly-shortened user text.
 */
export const STUDIO_UI_STATE_MAX_DRAFT_BODY_CHARS = 120_000
const STUDIO_UI_STATE_MAX_DRAFT_REFERENCES = 200
const STUDIO_UI_STATE_MAX_DRAFT_REFERENCE_CHARS = 2_000
export const STUDIO_UI_STATE_MAX_CONVERSATION_DRAFTS = maxConversationDrafts
export const STUDIO_UI_STATE_MAX_COLLAPSED_PROJECTS = maxCollapsedProjects
export const STUDIO_UI_STATE_MAX_SIDEBAR_STATE_CHARS = maxSidebarCharacters

const TrimmedId = z.string().trim().min(1).max(200)

/**
 * Audit UI-04 (26 Sep 2026): THE RENDERER PREFERENCES THAT OUTLIVE A RESTART.
 *
 * These were kept only in `localStorage`, which a new origin empties (then on
 * every boot; now one origin per installation, changing only when the recorded
 * address is busy (rehomed) or the profile is reset): the appearance reverted, Activity Inbox settings and analytics
 * consent were forgotten, "Later" on an update came back, and What's New took
 * the first-run branch after every update, so it never showed. Each is now
 * mirrored here, exactly as its writer stores it (an opaque string), and put
 * back into `localStorage` before the page's own scripts read it
 * (`CodevalancheDurableRendererPreferencesSeed`).
 *
 * A closed list on purpose: this document is not a general key-value store.
 */
export const STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS = [
  // Appearance (`codevalancheAppearanceRuntime.ts`): the full state, the
  // first-paint projection the inline boot script reads, and the `theme` mirror.
  "codevalanche-appearance-v1",
  "codevalanche-appearance-first-paint-v1",
  "theme",
  // Activity Inbox settings (`lib/ui/activity-inbox-preferences.ts`).
  "codevalanche.studio.activity-inbox.v2",
  // Analytics consent and the consented installation's identity.
  "codevalanche.analytics.consent",
  "codevalanche.analytics.account-device-choices",
  "codevalanche.analytics.installation",
  "codevalanche.analytics.first-success",
  // "Later" on an update notice: the version it hides.
  "codevalanche-studio:update-notice-dismissed",
  // The update-rollback notice: the install attempt it was dismissed for.
  "codevalanche-studio:update-rollback-notice-dismissed",
  // W6 item 3: the install attempt whose failed-start report was already sent.
  "codevalanche-studio:update-boot-failure-reported",
  // The release What's New last announced.
  "codevalanche.desktop.release-history.last-seen",
  "codevalanche-studio:pinned-projects:v1",
  // Maintainer, 30 Oct 2026: the icon each project wears (`codevalancheStudioProjectIcons.ts`).
  "codevalanche-studio:project-icons:v1",
  // Maintainer, 9 Nov 2026: each project's other folders from the New project window (`codevalancheStudioProjectFolders.ts`).
  "codevalanche-studio:project-folders:v1",
  // Maintainer, 10 Nov 2026: projects archived from Project settings (`project-settings/codevalancheStudioArchivedProjects.ts`).
  "codevalanche-studio:archived-projects:v1",
  // MENIURI-24n: the chats "Archive project" archived, so "Bring back" returns them (`project-settings/codevalancheStudioArchivedProjectChats.ts`).
  "codevalanche-studio:archived-project-chats:v1",
  // Maintainer, 11 Nov 2026: the groups folded in a project's left bar (`codevalancheStudioProjectSidebarFoldedGroups.ts`).
  "codevalanche-studio:sidebar-folded-groups:v1",
  // Maintainer, 13-14 Nov 2026: a project's task list view (`codevalancheStudioProjectSidebarView.ts`) and its
  // TASKS | DECISIONS tab (`codevalancheStudioProjectSidebarTab.ts`), kept across restarts.
  "codevalanche-studio:sidebar-task-view:v1",
  "codevalanche-studio:sidebar-tab:v1",
  // The order chosen in each left-bar list (`codevalancheStudioSidebarFocusSort.ts`).
  "codevalanche-studio:sidebar-task-sort:v1",
  // The cut run whose "last work stopped" line the person closed (`containers/codevalancheRecoveryNoticeDismissed.ts`).
  "codevalanche-studio:recovery-notice-dismissed",
  // Owner, 16 Nov 2026: the width the left bar was dragged to (`useCodevalancheStudioSidebarResize.ts`).
  "codevalanche-studio:sidebar-width:v1",
  "codevalanche-studio:visual-appearance:v1",
  // Maintainer, 2 Nov 2026: the open tabs and the "New bar (test)" switch (`codevalancheStudioProjectTabsStore.ts`).
  "codevalanche-studio:project-tabs:v1",
  "codevalanche-studio:new-bar:v1",
  // Maintainer, 8 Nov 2026: List / Tiles on Projects, Missions and Tasks (`codevalancheStudioBoardViewPreference.ts`).
  "codevalanche-studio:board-views:v1",
  // F01, 22 Dec 2026: each project's panel: its destination, filter and reading position (`codevalancheStudioTeamPlace.ts`).
  "codevalanche-studio:project-panel:v1",
  // f72, 21 Nov 2026: how much the screen reader is told (`codevalancheStudioScreenReaderPreference.ts`).
  "codevalanche-studio:screen-reader-level:v1",
  // Maintainer, 25 Nov 2026 (drum-30 step 4): where the reader was in each conversation (`transcript/readingPositionsDurable.ts`).
  "codevalanche-studio:reading-positions:v1",
  // Maintainer, 8 Nov 2026: opt-in error reports under "Help improve the app"
  // (`lib/codevalanche/errorReports/codevalancheErrorReports.ts`): the choice,
  // the reports waiting for a connection, today's sent marks, the last one sent.
  "codevalanche.error-reports.consent",
  "codevalanche.error-reports.queue",
  "codevalanche.error-reports.sent",
  "codevalanche.error-reports.last",
] as const

/**
 * Owner decision, 14 Oct 2026 (afternoon): the panes belong to the
 * conversation on screen -- which are open, their split tree with its ratios
 * and each pane's tab -- one entry per conversation, `<project>:<conversation>`
 * with each id URI-encoded, and one index naming them, the most recently
 * changed last (`codevalancheStudioPaneLayoutStorage.ts`). The renderer keeps
 * the CODEVALANCHE_STUDIO_PANE_LAYOUT_CONVERSATIONS_MAX most recent and
 * announces the oldest as removed; this document refuses a new entry past
 * twice that, so a renderer that never removes still cannot grow it without
 * bound. Each value carries its own schema version and a value the renderer
 * cannot read is "no panes".
 *
 * RETIRED HERE: the morning's per-project entries (`pane-layout:v1:<project>`).
 * They are not migrated; a document read back drops them like any unknown key.
 */
export const CODEVALANCHE_STUDIO_PANE_LAYOUT_STORAGE_PREFIX = "codevalanche-studio:pane-layout:v2:"
export const CODEVALANCHE_STUDIO_PANE_LAYOUT_INDEX_STORAGE_KEY = "codevalanche-studio:pane-layouts:v2"
export const CODEVALANCHE_STUDIO_PANE_LAYOUT_CONVERSATIONS_MAX = 100
export const STUDIO_UI_STATE_MAX_PANE_LAYOUT_ENTRIES = 2 * CODEVALANCHE_STUDIO_PANE_LAYOUT_CONVERSATIONS_MAX

export type StudioDurableRendererPreferenceKey = (typeof STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS)[number]
  | `codevalanche-studio:workspace-native-permission:v1:${string}`
  | `codevalanche-studio:app-native-permission:v1:${string}`
  | `codevalanche-studio:pane-layout:v2:${string}:${string}`
  | typeof CODEVALANCHE_STUDIO_PANE_LAYOUT_INDEX_STORAGE_KEY

/** Per value. The largest, the appearance state, is a few KiB. */
export const STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS = maxRendererPreferenceUnits

/** One conversation's panes (not the index). */
export function isStudioPaneLayoutConversationPreferenceKey(key: string): boolean {
  return /^codevalanche-studio:pane-layout:v2:[^:\s]{1,200}:[^:\s]{1,200}$/u.test(key)
}

export function isStudioDurableRendererPreferenceKey(key: string): key is StudioDurableRendererPreferenceKey {
  return (STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS as readonly string[]).includes(key)
    || /^codevalanche-studio:app-native-permission:v1:[^:]+:[^:]+:(?:codex|claude-code|zcode)$/u.test(key)
    || /^codevalanche-studio:workspace-native-permission:v1:[^:]+:[^:]+:[^:]+:[^:]+:(?:codex|claude-code|zcode)$/u.test(key)
    || isStudioPaneLayoutConversationPreferenceKey(key)
    || key === CODEVALANCHE_STUDIO_PANE_LAYOUT_INDEX_STORAGE_KEY
}

/** Tolerant: an unknown key or an over-long value is dropped, never the document. */
const StudioRendererPreferencesSchema = z.record(z.string(), z.unknown().optional()).prefault({}).transform((raw) => {
  const kept: Partial<Record<StudioDurableRendererPreferenceKey, string>> = {}
  for (const [key, value] of Object.entries(raw)) {
    if (!isStudioDurableRendererPreferenceKey(key)) continue
    if (typeof value !== "string" || value.length > STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS) continue
    kept[key] = value
  }
  return kept
})

export const StudioUiModelPreferenceSchema = z.object({
  modelId: z.string().trim().min(1).max(200),
  reasoningEffort: z.string().trim().min(1).max(64).nullable().prefault(null),
})

export type StudioUiModelPreference = z.infer<typeof StudioUiModelPreferenceSchema>

const DraftFileId = z.string().min(1).max(DRAFT_FILE_ID_UTF16)
/** One uploaded file of a draft, by its ids; the bytes are in the project's attachment store. Bounds as in `studio_ui.rs`. */
const StudioUiDraftAttachmentSchema = z.object({
  localId: DraftFileId,
  id: DraftFileId,
  batchId: DraftFileId,
  fileName: z.string().min(1).max(DRAFT_FILE_NAME_UTF16),
  mimeType: DraftFileId,
  sizeBytes: z.number().int().nonnegative(),
  kind: z.enum(["image", "document"]),
  largePaste: z.object({
    charCount: z.number().int().nonnegative(),
    lineCount: z.number().int().nonnegative(),
    byteCount: z.number().int().nonnegative(),
  }).optional(),
})
const STUDIO_UI_STATE_MAX_DRAFT_FILES = MAX_DRAFT_FILES

/**
 * The durable composer draft.
 *
 * DECISION (23 Dec 2026): UPLOADED attachments are durable, by their server
 * ids. They were left out as "a client-side staging handle", so a restart kept
 * the words and lost the files, although the server still held them. A file
 * whose upload has not finished has no id and is not saved. Reference SPELLINGS
 * are durable — they are text the user typed — and are round-tripped verbatim
 * exactly as the localStorage cache does.
 */
const StudioUiExactComposerDraftSchema = z.object({
  executionContext: CodevalancheComposerExecutionContextSchema.optional(),
  body: z.string().max(STUDIO_UI_STATE_MAX_DRAFT_BODY_CHARS),
  modelId: z.string().trim().max(200).prefault(""),
  reasoningEffort: z.string().trim().min(1).max(64).nullable().prefault(null),
  mode: z.string().trim().min(1).max(64).prefault("chat"),
  references: z.array(z.string().max(STUDIO_UI_STATE_MAX_DRAFT_REFERENCE_CHARS))
    .max(STUDIO_UI_STATE_MAX_DRAFT_REFERENCES)
    .prefault([]),
  workspaceRevision: z.string().trim().max(200).prefault(""),
  /** What a message that did not get through needs to be sent again; its words are `body` (agentChatLostFollowUpStorage.ts). */
  unsentMessage: z.record(z.string(), z.unknown()).optional(),
  /** Tolerant: a list this build cannot read costs the files, never the words. */
  attachments: z.array(StudioUiDraftAttachmentSchema).max(STUDIO_UI_STATE_MAX_DRAFT_FILES).optional().catch(undefined),
  /** Uploaded files taken out of the draft: they still hold their places in its batch (`StudioChatRemovedAttachments`). */
  removedAttachments: z.object({ batchId: DraftFileId, ids: z.array(DraftFileId).max(STUDIO_UI_STATE_MAX_DRAFT_FILES) }).optional().catch(undefined),
  updatedAt: z.string().datetime(),
})

/** Automatic uses the same persisted draft, identity, and revision clock. */
const StudioUiAutomaticComposerDraftSchema = StudioUiExactComposerDraftSchema.omit({ modelId: true }).extend({ modelChoice: CodevalancheAgentDefaultChoiceSchema }).strict()
export const StudioUiComposerDraftSchema = z.unknown().transform((value, context) => {
  const automatic = value !== null && typeof value === "object" && Object.hasOwn(value, "modelChoice")
  const parsed = (automatic ? StudioUiAutomaticComposerDraftSchema : StudioUiExactComposerDraftSchema).safeParse(value)
  if (parsed.success) return parsed.data
  context.addIssue({ code: z.ZodIssueCode.custom, message: "invalid_composer_draft" })
  return z.NEVER
})

export type StudioUiComposerDraft = z.infer<typeof StudioUiComposerDraftSchema>

export const StudioWorkspaceUiStateDocumentSchema = z.object({
  schemaVersion: z.literal(STUDIO_UI_STATE_SCHEMA_VERSION),
  workspaceId: TrimmedId,
  composerDrafts: z.record(z.string(), StudioUiComposerDraftSchema).prefault({}),
  /**
   * Live bug #1 (owner, 9 Oct 2026): when each conversation's draft was last
   * CLEARED (sent or emptied), by the draft's own clock. A clear deletes the
   * draft, and an absence cannot refuse anything: a save of the words that was
   * still in flight when Send was pressed landed after the clear and brought
   * them back. A save not newer than this is refused. Tolerant: an entry this
   * build cannot read costs the guard, never the drafts.
   */
  composerDraftClearedAt: z.record(z.string(), z.string().datetime()).catch({}),
  updatedAt: z.string().datetime(),
})

export type StudioWorkspaceUiStateDocument = z.infer<typeof StudioWorkspaceUiStateDocumentSchema>

export const StudioAppUiStateDocumentSchema = z.object({
  schemaVersion: z.literal(STUDIO_UI_STATE_SCHEMA_VERSION),
  tenantId: TrimmedId,
  userId: TrimmedId,
  /** The last model chosen ANYWHERE, the app-wide fallback behind D33. */
  lastModelPreference: StudioUiModelPreferenceSchema.nullable().prefault(null),
  /** Descriptive typed intent; parsing it grants no native execution authority. */
  lastModelChoicePreference: CodevalancheModelPreferenceSchema.nullable().optional().catch(null),
  collapsedProjectIds: z.array(TrimmedId).max(STUDIO_UI_STATE_MAX_COLLAPSED_PROJECTS).prefault([]),
  sidebarCollapsed: z.boolean().nullable().prefault(null),
  /**
   * The sidebar organizer document, carried as the OPAQUE JSON string the
   * renderer already writes to `localStorage`.
   *
   * Deliberately not re-modelled here. The organizer's shape — groups, the
   * Group/Project segmentation, the collapsed group ids — belongs to
   * `codevalancheStudioSidebarOrganizerModel`, which already owns a tolerant
   * parser and a default. Duplicating that shape server-side would give the
   * document two schemas that have to agree, and the one further from the
   * renderer would be the one that silently discards a field.
   */
  sidebarOrganizerState: z.string().max(STUDIO_UI_STATE_MAX_SIDEBAR_STATE_CHARS).nullable().prefault(null),
  /** Audit UI-04: see `STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS`. */
  rendererPreferences: StudioRendererPreferencesSchema,
  updatedAt: z.string().datetime(),
})

export type StudioAppUiStateDocument = z.infer<typeof StudioAppUiStateDocumentSchema>

export function createEmptyStudioAppUiStateDocument(input: {
  tenantId: string
  userId: string
  now?: string
}): StudioAppUiStateDocument {
  return {
    schemaVersion: STUDIO_UI_STATE_SCHEMA_VERSION,
    tenantId: input.tenantId.trim(),
    userId: input.userId.trim(),
    lastModelPreference: null,
    lastModelChoicePreference: null,
    collapsedProjectIds: [],
    sidebarCollapsed: null,
    sidebarOrganizerState: null,
    rendererPreferences: {},
    updatedAt: input.now ?? new Date().toISOString(),
  }
}

export function createEmptyStudioWorkspaceUiStateDocument(input: {
  workspaceId: string
  now?: string
}): StudioWorkspaceUiStateDocument {
  return {
    schemaVersion: STUDIO_UI_STATE_SCHEMA_VERSION,
    workspaceId: input.workspaceId.trim(),
    composerDrafts: {},
    composerDraftClearedAt: {},
    updatedAt: input.now ?? new Date().toISOString(),
  }
}

/**
 * Tolerant read. A document this build cannot parse is treated as ABSENT, not
 * as an error: UI state is a convenience, and refusing to open Studio because a
 * collapsed-project list is malformed would trade a small loss for a total one.
 */
export function normalizeStudioAppUiStateDocument(
  value: unknown,
): StudioAppUiStateDocument | null {
  const parsed = StudioAppUiStateDocumentSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

// A failed read and an empty first-run document have different write rights.
// Even the first run returns an identified document with a timestamp.
const noFailure = { error: z.never().optional(), code: z.never().optional() }
const AppRead = NativeAppState.extend({ ...noFailure, studioUiState: StudioAppUiStateDocumentSchema })
const SidebarSave = NativeAppState.extend({ ...noFailure, studioUiState: z.object({
  sidebarOrganizerState: z.string().max(STUDIO_UI_STATE_MAX_SIDEBAR_STATE_CHARS).nullable(),
}) })
// Older versions may omit the workspace or explicitly report a false move.
const DraftRead = NativeDrafts.omit({ waitingEditMoved: true }).extend({
  ...noFailure,
  workspaceId: NativeDrafts.shape.workspaceId.min(1).optional(),
  waitingEditMove: z.boolean().optional(),
})

export function readStudioAppUiStateReply(value: unknown) {
  return AppRead.safeParse(value).data?.studioUiState ?? null
}

export function confirmsStudioSidebarSave(value: unknown, expected: string | null) {
  const reply = SidebarSave.safeParse(value)
  return reply.success && reply.data.studioUiState.sidebarOrganizerState === expected
}

export function readStudioDraftsReply(value: unknown, workspaceId: string) {
  const reply = DraftRead.safeParse(value)
  if (!reply.success || reply.data.workspaceId !== undefined && reply.data.workspaceId !== workspaceId) return null
  return reply.data
}

export function normalizeStudioWorkspaceUiStateDocument(
  value: unknown,
): StudioWorkspaceUiStateDocument | null {
  const parsed = StudioWorkspaceUiStateDocumentSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/** A draft with nothing in it is an ABSENCE, not a value worth persisting. */
export function isEmptyStudioUiComposerDraft(draft: StudioUiComposerDraft): boolean {
  return draft.body.trim().length === 0 && draft.references.length === 0 && !draft.attachments?.length
    && !draft.executionContext?.environment && !(draft.executionContext?.additionalFolderPaths.length)
}

/**
 * Plan fundație A2 (3 Dec 2026): the draft map is bounded by REFUSAL, never by
 * eviction. A write that would add a draft past `maxDrafts` is refused whole, so
 * no other conversation's saved words go to make room; editing, shrinking or
 * emptying a draft that is already saved stays possible. Same rule as the
 * native writer (`studio_ui.rs`).
 */
export function studioUiComposerDraftsFit(
  drafts: Record<string, StudioUiComposerDraft>,
  conversationId: string,
  maxDrafts = STUDIO_UI_STATE_MAX_CONVERSATION_DRAFTS,
): boolean {
  return conversationId in drafts || Object.keys(drafts).length < maxDrafts
}

export class StudioComposerDraftsFullError extends Error {
  readonly code = "studio_composer_drafts_full"
  constructor() {
    super("This project holds too many unsent drafts to save another one.")
    this.name = "StudioComposerDraftsFullError"
  }
}

type StudioModelPreferenceFallbackSource =
  | "conversation"
  | "workspace"
  | "app"
  /** Nothing was recorded; the first runnable connected row stands in. */
  | "default"
  | "none"

export type StudioModelPreferenceResolution = {
  preference: StudioUiModelPreference | null
  source: StudioModelPreferenceFallbackSource
}

/**
 * THE fallback order, in one place, for both halves of the app.
 *
 * conversation > workspace > app > default by connection.
 *
 * A conversation that recorded its own model opens on it (owner, 2026-09-02:
 * picking a model in one conversation must not change another). A conversation
 * that never recorded one — every New task — falls to the project's preference,
 * and a project that has none falls to the last model the user picked anywhere,
 * which is the only answer that is not a silent substitution (D33).
 *
 * THE LAST RUNG IS NEW (audit 2026-09-11 §5.2 point 4). The chain used to end
 * in nothing, and the reference system reaches exactly that: the account
 * restore fails, Studio runs as the Guest tenant whose `lastModelPreference` is
 * null, `settings.defaultModelId` is null, and five connected providers sat
 * behind a composer reading "Select model". Claude Code's chain ends in a model
 * by construction; this one now does too. It is still not a substitution: the
 * caller supplies a row it has already proved can RUN, and supplies none when
 * there is no such row.
 */
export function resolveStudioModelPreference(input: {
  conversation?: StudioUiModelPreference | null
  workspace?: StudioUiModelPreference | null
  app?: StudioUiModelPreference | null
  /** The first runnable row, resolved by the caller from the served catalog. */
  defaultByConnection?: StudioUiModelPreference | null
}): StudioModelPreferenceResolution {
  const conversation = normalizeStudioUiModelPreference(input.conversation)
  if (conversation) return { preference: conversation, source: "conversation" }
  const workspace = normalizeStudioUiModelPreference(input.workspace)
  if (workspace) return { preference: workspace, source: "workspace" }
  const app = normalizeStudioUiModelPreference(input.app)
  if (app) return { preference: app, source: "app" }
  const defaultByConnection = normalizeStudioUiModelPreference(input.defaultByConnection)
  if (defaultByConnection) return { preference: defaultByConnection, source: "default" }
  return { preference: null, source: "none" }
}

export function normalizeStudioUiModelPreference(
  value: unknown,
): StudioUiModelPreference | null {
  if (value === null || value === undefined) return null
  const parsed = StudioUiModelPreferenceSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}
