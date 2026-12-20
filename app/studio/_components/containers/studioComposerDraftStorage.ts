import { readStudioComposerContentIntent } from "./studioComposerContentIntent.ts"
import { normalizeStoredQueuedNativeParameterIntent } from "./studioComposerDraftNativeParameterStorage.ts"
import { CodevalancheComposerExecutionContextSchema } from "../../../../lib/codevalanche/workspace/workspaceExecutionContextSchema.ts"
import { announceCodevalancheDurableRendererPreference } from "../../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
/**
 * Composer draft persistence for Codevalanche Studio chat: draft/prompt IDs,
 * localStorage keys, read/write/clear of per-conversation composer drafts,
 * stored-draft (de)serialization, reply-draft quoting, and the workspace
 * revision helpers that decide when a draft is revision-sensitive.
 *
 * All storage access is best-effort and guarded for non-browser runtimes;
 * the live composer state in the reducer stays authoritative.
 */

import type { ChatModelIntelligenceLevel } from "../codevalancheChatModelPolicy.ts"
import { buildStudioChatAttachmentBatchId } from "./studioChatAttachmentModel.ts"
import { normalizeStoredComposerDraftAttachment } from "./studioComposerDraftAttachmentStorage.ts"
import { normalizeComposerRunDraft, resolveComposerDraftWebStorage, readComposerRunDraftStorage, writeComposerRunDraftStorage, clearComposerRunDraftStorage, serializePreservedComposerDraftForStorage, describeComposerRunDraftStorageSelection, legacyComposerDraftMayReplace, legacyQueuedDraftsMayClear, type StudioChatComposerRunDraft } from "./studioComposerRunDraftStorage.ts"
export { serializeComposerRunDraftForStorage, readCodevalancheStudioComposerRunDraftPersistedDetail } from "./studioComposerRunDraftStorage.ts"
export type { StudioChatComposerRunDraft } from "./studioComposerRunDraftStorage.ts"
import { STUDIO_CHAT_QUEUED_PROMPT_LIMIT } from "./agentChatQueuedPromptOperations.ts"
import type { StudioChatPendingAttachment, StudioChatPromptDraft } from "@/app/studio/_state/studioReducer"
import type { CodevalancheWorkspaceAgentRequestMode } from "@/lib/codevalanche/workspace/workspaceSchemas.ts"
import { CodevalancheModelChoiceSchema } from "../../../../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts"
import type { CodevalancheModelChoice, CodevalancheRunModelChoice } from "../../../../lib/ai/codevalancheProviderContracts.ts"
import { serializeCodevalancheRunModelChoice } from "../../../../lib/ai/codevalancheAgentDefaultChoice.ts"
import { isCodevalancheHarnessDefaultModelId } from "../../../../lib/ai/codevalancheHarnessDefaultModel.ts"
import {
  createCodevalancheNativePermissionFromCatalog,
  createCodevalancheHarnessDefaultNativePermission,
  normalizeCodevalancheNativePermission,
  revalidateCodevalancheNativePermission,
  type CodevalancheNativePermissionCatalog,
  type CodevalancheNativePermission,
} from "../../../../lib/ai/codevalancheNativePermission.ts"
import {
  isCodevalancheStudioUnrestrictedPermissionMode,
  resolveCodevalancheStudioPermissionModeSelection,
  type CodevalancheStudioPermissionModeEntryPoint,
} from "../codevalancheStudioPermissionModes.ts"
import {
  readRenamedWebStorageValue,
  resolveCodevalancheLegacyWebStorageKey,
  resolveCodevalancheWindowWebStorage,
} from "../../../../lib/ui/codevalancheRenamedWebStorage.ts"

export const STUDIO_CHAT_CONVERSATION_DRAFT_STORAGE_PREFIX = "codevalanche-studio:composer-draft:v2:"
export const STUDIO_CHAT_QUEUED_PROMPTS_STORAGE_PREFIX = "codevalanche-studio:queued-prompts:"
export const STUDIO_CHAT_WORKSPACE_MODEL_PREFERENCE_STORAGE_PREFIX = "codevalanche-studio:workspace-model:"
export const STUDIO_CHAT_WORKSPACE_NATIVE_PERMISSION_PREFERENCE_STORAGE_PREFIX =
  "codevalanche-studio:workspace-native-permission:v1:"
/**
 * The app-wide last used permission mode per harness — the third step of the
 * preselection chain, consulted when the conversation and the workspace have
 * nothing recorded. Scoped to the signed-in subject, not to a project.
 */
export const STUDIO_CHAT_APP_NATIVE_PERMISSION_PREFERENCE_STORAGE_PREFIX =
  "codevalanche-studio:app-native-permission:v1:"
const LEGACY_STUDIO_CHAT_CONVERSATION_DRAFT_STORAGE_PREFIX = "codevalanche-studio:composer-draft:"
function writeNativePermissionPreference(key: string, serialized: string) {
  window.localStorage.setItem(key, serialized)
  announceCodevalancheDurableRendererPreference(key, serialized)
}

export type StudioComposerDraftStorageSubject = {
  tenantId: string
  userId: string
}

export type StudioChatWorkspaceModelPreference = {
  modelId: string
  reasoningEffort: ChatModelIntelligenceLevel | null
}

/** Same cache key, a new explicit arm; no row key is stored as a model id. */
type StudioChatWorkspaceRunModelPreference = {
  selectionVersion: 2
  modelChoice: CodevalancheRunModelChoice
  reasoningEffort: ChatModelIntelligenceLevel | null
}

export type StudioChatWorkspaceNativePermissionPreferenceScope = {
  subject: StudioComposerDraftStorageSubject
  workspaceId: string
  workspaceRoot: string
  harnessId: string
}

export type StudioChatAppNativePermissionPreferenceScope = {
  subject: StudioComposerDraftStorageSubject
  harnessId: string
}

export type StudioChatWorkspaceNativePermissionStoredPreference =
  | CodevalancheNativePermission
  | { readonly kind: "native"; readonly permission: CodevalancheNativePermission }
  | { readonly kind: "legacy"; readonly raw: unknown }

export type StudioChatComposerDraft = {
  id: string
  /** Identity of a submitted draft available for exact resubmission. */
  pendingAdmissionKey?: string
  pendingAdmissionCreatedAt?: string
  pendingAdmissionReceipt?: true
  retryAdmittedRunId?: string
  body: string
  createdAt: string
  updatedAt: string
  /** Owner content identity, including an explicit clear, for durable Steer recovery. */
  contentIntent?: string
  clearedAt?: string // Live bug #1: when the words were last sent or emptied (`useStudioComposerDraft`).
  workspaceRevision: string
  attachments: StudioChatPendingAttachment[]
  attachmentBatchId: string
  modelId: string
  /** Selection-time connection identity, revalidated by the server. */
  modelChoice?: CodevalancheModelChoice
  reasoningEffort: ChatModelIntelligenceLevel | null
  mode: CodevalancheWorkspaceAgentRequestMode
  /**
   * Canonical composer reference spellings. Round-tripping SPELLINGS (not
   * parsed objects) is the point: a durable draft written by one build and
   * restored by another keeps the exact text of every reference, so a spelling
   * this build cannot read is still there to be refused at submit.
   */
  executionContext?: StudioChatPromptDraft["executionContext"]
  references?: string[]
}

/**
 * MIGRATION DECISION (recorded, not assumed).
 *
 * Tolerant read, NO version bump. The draft key is already `:v2:`, and a third
 * version would discard every in-flight draft on upgrade — that is unsent user
 * text, so the cost of a bump is data loss, while the cost of tolerance is one
 * optional field. A draft written before references existed has no `references`
 * key and loads as a draft with no references.
 *
 * FAIL-CLOSED on undecodable. A `references` value that is present but is not
 * an array of strings cannot be repaired without inventing user intent, so the
 * whole draft is refused (`null`) rather than restored minus its context.
 * Strings this build's parser rejects are NOT refused here: they are kept
 * verbatim and refused at submit, where the user can see why.
 */
export function normalizeStoredComposerReferenceSpellings(
  value: unknown,
): { ok: true; references: string[] } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, references: [] }
  if (!Array.isArray(value)) return { ok: false }
  const references: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string") return { ok: false }
    references.push(entry)
  }
  return { ok: true, references }
}

export function patchStudioChatComposerDraft(input: {
  draft: StudioChatComposerDraft
  patch: Partial<Omit<StudioChatComposerDraft, "id" | "createdAt">>
  updatedAt?: string
}): StudioChatComposerDraft {
  return {
    ...input.draft,
    ...input.patch,
    updatedAt: input.updatedAt ?? new Date().toISOString(),
  }
}

export function buildStudioChatPromptDraftId() {
  const id = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`
  return `cq_${id.replace(/[^A-Za-z0-9_-]+/g, "_")}`
}

export function buildStudioChatComposerDraftId() {
  const id = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`
  return `ccd_${id.replace(/[^A-Za-z0-9_-]+/g, "_")}`
}

export function buildStudioChatComposerDraft(input: {
  body: string
  attachments: StudioChatPendingAttachment[]
  attachmentBatchId: string
  workspaceRevision: string
  modelId: string
  modelChoice?: CodevalancheModelChoice
  reasoningEffort: ChatModelIntelligenceLevel | null
  mode: CodevalancheWorkspaceAgentRequestMode
  executionContext?: StudioChatPromptDraft["executionContext"]
  references?: readonly string[]
}): StudioChatComposerDraft {
  const now = new Date().toISOString()
  return {
    id: buildStudioChatComposerDraftId(),
    ...(input.executionContext ? { executionContext: structuredClone(input.executionContext) } : {}),
    body: input.body,
    createdAt: now,
    updatedAt: now,
    workspaceRevision: input.workspaceRevision,
    attachments: input.attachments,
    attachmentBatchId: input.attachmentBatchId,
    modelId: input.modelId,
    ...(input.modelChoice ? { modelChoice: input.modelChoice } : {}),
    reasoningEffort: input.reasoningEffort,
    mode: input.mode,
    ...(input.references && input.references.length > 0
      ? { references: [...input.references] }
      : {}),
  }
}

export function getComposerDraftStorageKey(
  subject: StudioComposerDraftStorageSubject,
  workspaceId: string,
  conversationId: string,
) {
  return [
    STUDIO_CHAT_CONVERSATION_DRAFT_STORAGE_PREFIX,
    encodeURIComponent(subject.tenantId),
    ":",
    encodeURIComponent(subject.userId),
    ":",
    encodeURIComponent(workspaceId),
    ":",
    encodeURIComponent(conversationId),
  ].join("")
}

export function getQueuedPromptsStorageKey(workspaceId: string, conversationId: string) {
  return `${STUDIO_CHAT_QUEUED_PROMPTS_STORAGE_PREFIX}${workspaceId}:${conversationId}`
}

/**
 * The last model the user chose ANYWHERE, as a fallback for a workspace that
 * has no preference of its own.
 *
 * Per-workspace memory alone means every new project and every individual
 * task opens on a hard default. Measured on the installed build, 2026-09-04:
 * a model picked forty seconds earlier (Sonnet 5, Ultracode) was replaced by
 * 5.6-Luna at Medium the moment New task was pressed, silently, on the one
 * setting on that screen that decides what the run costs. The workspace
 * preference still wins wherever it exists; this only answers when nothing
 * else does.
 */
export function getAppModelPreferenceStorageKey() {
  return `${STUDIO_CHAT_WORKSPACE_MODEL_PREFERENCE_STORAGE_PREFIX}app`
}

export function getWorkspaceModelPreferenceStorageKey(workspaceId: string) {
  return `${STUDIO_CHAT_WORKSPACE_MODEL_PREFERENCE_STORAGE_PREFIX}${workspaceId}`
}

export function getWorkspaceNativePermissionPreferenceStorageKey(
  scope: StudioChatWorkspaceNativePermissionPreferenceScope,
) {
  return [
    STUDIO_CHAT_WORKSPACE_NATIVE_PERMISSION_PREFERENCE_STORAGE_PREFIX,
    encodeURIComponent(scope.subject.tenantId),
    ":",
    encodeURIComponent(scope.subject.userId),
    ":",
    encodeURIComponent(scope.workspaceId),
    ":",
    encodeURIComponent(scope.workspaceRoot),
    ":",
    encodeURIComponent(scope.harnessId),
  ].join("")
}

export function getAppNativePermissionPreferenceStorageKey(
  scope: StudioChatAppNativePermissionPreferenceScope,
) {
  return [
    STUDIO_CHAT_APP_NATIVE_PERMISSION_PREFERENCE_STORAGE_PREFIX,
    encodeURIComponent(scope.subject.tenantId),
    ":",
    encodeURIComponent(scope.subject.userId),
    ":",
    encodeURIComponent(scope.harnessId),
  ].join("")
}

export function readStoredWorkspaceNativePermissionPreference(
  scope: StudioChatWorkspaceNativePermissionPreferenceScope,
): StudioChatWorkspaceNativePermissionStoredPreference | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(getWorkspaceNativePermissionPreferenceStorageKey(scope))
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    return normalizeCodevalancheNativePermission(parsed, scope.harnessId)
      ?? { kind: "legacy", raw: parsed }
  } catch {
    return null
  }
}

export function writeStoredWorkspaceNativePermissionPreference(input: {
  subject: StudioComposerDraftStorageSubject
  workspaceId: string
  workspaceRoot: string
  permission: CodevalancheNativePermission
}) {
  if (typeof window === "undefined") return
  const permission = normalizeCodevalancheNativePermission(input.permission, input.permission.contractId)
  if (!permission) return
  try {
    writeNativePermissionPreference(
      getWorkspaceNativePermissionPreferenceStorageKey({
        subject: input.subject,
        workspaceId: input.workspaceId,
        workspaceRoot: input.workspaceRoot,
        harnessId: permission.contractId,
      }),
      JSON.stringify(permission),
    )
  } catch {
    // Preference persistence is best-effort; the active picker remains authoritative.
  }
}

export function readStoredAppNativePermissionPreference(
  scope: StudioChatAppNativePermissionPreferenceScope,
): StudioChatWorkspaceNativePermissionStoredPreference | null {
  if (typeof window === "undefined") return null
  try {
    const raw = window.localStorage.getItem(getAppNativePermissionPreferenceStorageKey(scope))
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    return normalizeCodevalancheNativePermission(parsed, scope.harnessId)
      ?? { kind: "legacy", raw: parsed }
  } catch {
    return null
  }
}

export function writeStoredAppNativePermissionPreference(input: {
  subject: StudioComposerDraftStorageSubject
  permission: CodevalancheNativePermission
}) {
  if (typeof window === "undefined") return
  const permission = normalizeCodevalancheNativePermission(input.permission, input.permission.contractId)
  if (!permission) return
  try {
    writeNativePermissionPreference(
      getAppNativePermissionPreferenceStorageKey({
        subject: input.subject,
        harnessId: permission.contractId,
      }),
      JSON.stringify(permission),
    )
  } catch {
    // Preference persistence is best-effort; the active picker remains authoritative.
  }
}

function readStoredPermissionModeId(
  stored: StudioChatWorkspaceNativePermissionStoredPreference | null | undefined,
): string | null {
  if (!stored) return null
  if ("kind" in stored) return stored.kind === "native" ? stored.permission.value : null
  return stored.value
}

/** A remembered choice is presentation only until a fresh catalog allows it. */
export function resolveWorkspaceNativePermissionPreferredProfileId(input: {
  harnessId: string | null
  explicitlySelected: CodevalancheNativePermission | null | undefined
  stored: StudioChatWorkspaceNativePermissionStoredPreference | null | undefined
  appStored: StudioChatWorkspaceNativePermissionStoredPreference | null | undefined
  conversationModeId: string | null
  entryPoint: CodevalancheStudioPermissionModeEntryPoint
  advertisedModeIds: readonly string[]
}): string | null {
  const explicit = normalizeCodevalancheNativePermission(input.explicitlySelected, input.harnessId)
  if (explicit) return explicit.value
  return resolveCodevalancheStudioPermissionModeSelection({
    harnessId: input.harnessId, advertisedModeIds: input.advertisedModeIds,
    entryPoint: input.entryPoint, conversationModeId: input.conversationModeId,
    workspaceModeId: readStoredPermissionModeId(input.stored), appModeId: readStoredPermissionModeId(input.appStored),
  }).modeId
}

/**
 * The composer never opens on "no selection". Precedence, highest first:
 *
 *   the mode picked in THIS session
 *     -> the conversation's own remembered mode
 *     -> the workspace's last used mode for that harness
 *     -> the app-wide last used mode for that harness
 *     -> the harness's own setting (#54, owner 11 Oct 2026: for Claude Code,
 *        Codex and ZCode the internal "nothing picked" selection, which
 *        launches with no permission of Codevalanche's at all and which the
 *        picker shows as the mode the harness reports, never as a row)
 *
 * The entry point decides how much of the chain applies: a brand-new project
 * has no workspace history to inherit, and a task with no project starts at
 * the harness default.
 */
export function resolveWorkspaceNativePermissionPreference(input: {
  harnessId: string | null | undefined
  explicitlySelected: CodevalancheNativePermission | null | undefined
  stored: StudioChatWorkspaceNativePermissionStoredPreference | null | undefined
  appStored?: StudioChatWorkspaceNativePermissionStoredPreference | null
  conversationModeId?: string | null
  entryPoint?: CodevalancheStudioPermissionModeEntryPoint
  catalog: CodevalancheNativePermissionCatalog | null | undefined
}): CodevalancheNativePermission | null {
  if (!input.harnessId) return null
  const explicit = revalidateCodevalancheNativePermission({
    catalog: input.catalog,
    harnessId: input.harnessId,
    value: input.explicitlySelected,
  })
  if (explicit) return explicit
  if (input.explicitlySelected) return null
  const catalog = input.catalog?.harnessId === input.harnessId && input.catalog.providerSupported
    ? input.catalog
    : null
  const selection = resolveCodevalancheStudioPermissionModeSelection({
    harnessId: input.harnessId,
    advertisedModeIds: catalog?.profiles.filter((profile) => profile.allowed).map((profile) => profile.id) ?? [],
    entryPoint: input.entryPoint ?? "project",
    conversationModeId: input.conversationModeId ?? null,
    workspaceModeId: readStoredPermissionModeId(input.stored),
    appModeId: readStoredPermissionModeId(input.appStored),
  })
  const resolved = selection.modeId
    ? createCodevalancheNativePermissionFromCatalog({
      catalog,
      harnessId: input.harnessId,
      profileId: selection.modeId,
    })
    : null
  // Profile not (yet) readable: send as the harness default and let the CLI decide.
  return resolved ?? createCodevalancheHarnessDefaultNativePermission(input.harnessId)
}

/**
 * N4 / B19: a mode picked in this session stays with the conversation it was
 * picked in when it is unrestricted (`tone: "warning"`). The composer
 * container lives per project, so without this a Full access picked in one
 * conversation would open every other (or a new) conversation of the project
 * on it. A safe pick keeps following the person around the project, as before.
 */
export function selectConversationScopedNativePermissionSelection(input: {
  harnessId: string | null | undefined
  permission: CodevalancheNativePermission | null | undefined
  /** The conversation the pick was made in (the draft id for a New task). */
  selectedInConversationId: string | null | undefined
  conversationId: string
}): CodevalancheNativePermission | null {
  const permission = input.permission ?? null
  if (!permission) return null
  if (!isCodevalancheStudioUnrestrictedPermissionMode({ harnessId: input.harnessId, modeId: permission.value })) return permission
  return input.selectedInConversationId?.trim() && input.selectedInConversationId.trim() === input.conversationId.trim()
    ? permission
    : null
}

export function selectWorkspaceNativePermissionSelections(input: {
  selectionsAuthorityIdentity: string
  currentAuthorityIdentity: string
  selections: Record<string, CodevalancheNativePermission>
}): Record<string, CodevalancheNativePermission> {
  return input.selectionsAuthorityIdentity === input.currentAuthorityIdentity
    ? input.selections
    : {}
}

export function readStoredWorkspaceModelPreference(
  workspaceId: string,
): StudioChatWorkspaceModelPreference | null {
  return readRenamedWebStorageValue({
    storage: resolveCodevalancheWindowWebStorage(),
    key: getWorkspaceModelPreferenceStorageKey(workspaceId),
    validate: (raw) => {
      if (!raw) return null
      try {
        return normalizeStoredWorkspaceModelPreference(JSON.parse(raw))
      } catch {
        return null
      }
    },
  })
}

export function readStoredAppModelPreference(): StudioChatWorkspaceModelPreference | null {
  return readRenamedWebStorageValue({
    storage: resolveCodevalancheWindowWebStorage(),
    key: getAppModelPreferenceStorageKey(),
    validate: (raw) => {
      if (!raw) return null
      try {
        return normalizeStoredWorkspaceModelPreference(JSON.parse(raw))
      } catch {
        return null
      }
    },
  })
}

export function writeStoredWorkspaceModelPreference(
  workspaceId: string,
  preference: StudioChatWorkspaceModelPreference,
) {
  if (typeof window === "undefined") return
  const normalized = normalizeStoredWorkspaceModelPreference(preference)
  if (!normalized || isCodevalancheHarnessDefaultModelId(normalized.modelId)) return
  try {
    window.localStorage.setItem(
      getWorkspaceModelPreferenceStorageKey(workspaceId),
      JSON.stringify(normalized),
    )
    // Written in the same breath: a choice made in one workspace is the best
    // answer available to the next one that has none.
    window.localStorage.setItem(getAppModelPreferenceStorageKey(), JSON.stringify(normalized))
  } catch {
    // Preference persistence is best-effort; the active picker remains authoritative.
  }
}

/**
 * Seeds ONLY the app-wide key, without claiming the value as any project's own
 * preference.
 *
 * Used when the durable server-side store answers on mount after a restart:
 * `localStorage` is empty because the shell bound a new loopback origin, and
 * the app-wide fallback has to be back in the cache before the rest of the
 * boot reads it. Writing through `writeStoredWorkspaceModelPreference` would
 * ALSO stamp the value as the selected project's recorded choice, which it is
 * not.
 */
export function writeStoredAppModelPreference(
  preference: StudioChatWorkspaceModelPreference,
) {
  if (typeof window === "undefined") return
  const normalized = normalizeStoredWorkspaceModelPreference(preference)
  if (!normalized || isCodevalancheHarnessDefaultModelId(normalized.modelId)) return
  try {
    window.localStorage.setItem(getAppModelPreferenceStorageKey(), JSON.stringify(normalized))
  } catch {
    // Preference persistence is best-effort; the active picker remains authoritative.
  }
}

export function normalizeStoredWorkspaceModelPreference(
  value: unknown,
): StudioChatWorkspaceModelPreference | null {
  if (!value || typeof value !== "object") return null
  const candidate = value as Partial<StudioChatWorkspaceModelPreference>
  const modelId = typeof candidate.modelId === "string" ? candidate.modelId.trim() : ""
  if (!modelId) return null
  return {
    modelId,
    reasoningEffort: normalizeStoredComposerDraftReasoning(candidate.reasoningEffort),
  }
}

function normalizeStoredWorkspaceRunModelPreference(value: unknown): StudioChatWorkspaceRunModelPreference | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const candidate = value as Record<string, unknown>
  if (candidate.selectionVersion !== 2 || Object.keys(candidate).some((key) => !["selectionVersion", "modelChoice", "reasoningEffort"].includes(key))) return null
  try {
    return {
      selectionVersion: 2,
      modelChoice: serializeCodevalancheRunModelChoice(candidate.modelChoice),
      reasoningEffort: normalizeStoredComposerDraftReasoning(candidate.reasoningEffort),
    }
  } catch {
    return null
  }
}

export function readStoredWorkspaceRunModelPreference(workspaceId: string): StudioChatWorkspaceRunModelPreference | null {
  return readStoredRunModelPreferenceAtKey(getWorkspaceModelPreferenceStorageKey(workspaceId))
}

export function readStoredAppRunModelPreference(): StudioChatWorkspaceRunModelPreference | null {
  return readStoredRunModelPreferenceAtKey(getAppModelPreferenceStorageKey())
}

function readStoredRunModelPreferenceAtKey(key: string): StudioChatWorkspaceRunModelPreference | null {
  return readRenamedWebStorageValue({
    storage: resolveCodevalancheWindowWebStorage(), key,
    validate: (raw) => {
      try { return normalizeStoredWorkspaceRunModelPreference(JSON.parse(raw)) } catch { return null }
    },
  })
}

/** Canonical selection write; the server still revalidates its native reference. */
export function writeStoredWorkspaceRunModelPreference(
  workspaceId: string,
  preference: Omit<StudioChatWorkspaceRunModelPreference, "selectionVersion">,
): void {
  if (typeof window === "undefined") return
  const normalized = normalizeStoredWorkspaceRunModelPreference({ selectionVersion: 2, ...preference })
  if (!normalized) return
  try {
    const serialized = JSON.stringify(normalized)
    window.localStorage.setItem(getWorkspaceModelPreferenceStorageKey(workspaceId), serialized)
    window.localStorage.setItem(getAppModelPreferenceStorageKey(), serialized)
  } catch {
    // As with exact preferences, a blocked cache grants no execution authority.
  }
}

export function readStoredComposerDraftState(
  subject: StudioComposerDraftStorageSubject,
  workspaceId: string,
  conversationId: string,
  fallbackWorkspaceRevision: string,
): StudioChatComposerDraft | null {
  if (typeof window === "undefined") {
    return null
  }
  try {
    purgeLegacyComposerDraft(workspaceId, conversationId)
    return readRenamedWebStorageValue({
      storage: resolveComposerDraftWebStorage(),
      key: getComposerDraftStorageKey(subject, workspaceId, conversationId),
      validate: (raw) => {
        if (!raw) return null
        try {
          return normalizeStoredComposerDraft(JSON.parse(raw), fallbackWorkspaceRevision, workspaceId)
        } catch {
          return null
        }
      },
    })
  } catch {
    return null
  }
}

export function normalizeStoredComposerRunDraft(value: unknown, fallbackWorkspaceRevision: string, workspaceId?: string) {
  return normalizeComposerRunDraft(value, content => normalizeStoredComposerDraft(content, fallbackWorkspaceRevision, workspaceId))
}
export function normalizeStoredQueuedRunPrompts(value: unknown, fallbackWorkspaceRevision: string, workspaceId?: string) {
  return Array.isArray(value) ? value.slice(0, STUDIO_CHAT_QUEUED_PROMPT_LIMIT).flatMap(candidate => {
    const read = normalizeComposerRunDraft(candidate, content => normalizeStoredQueuedPrompt(content, fallbackWorkspaceRevision, workspaceId))
    return read ? [read] : []
  }) : []
}
export function readStoredQueuedRunPromptsState(workspaceId: string, conversationId: string, fallbackWorkspaceRevision: string) {
  return readComposerRunDraftStorage(getQueuedPromptsStorageKey(workspaceId, conversationId), value => normalizeStoredQueuedRunPrompts(value, fallbackWorkspaceRevision, workspaceId)) ?? []
}
export function readStoredComposerRunDraftState(subject: StudioComposerDraftStorageSubject, workspaceId: string, conversationId: string, fallbackWorkspaceRevision: string) {
  return readComposerRunDraftStorage(getComposerDraftStorageKey(subject, workspaceId, conversationId), value => normalizeStoredComposerRunDraft(value, fallbackWorkspaceRevision, workspaceId))
}
export function writeStoredComposerRunDraftState(subject: StudioComposerDraftStorageSubject, workspaceId: string, conversationId: string, draft: StudioChatComposerRunDraft) {
  if (isDeletedConversation(workspaceId, conversationId)) return
  writeComposerRunDraftStorage(getComposerDraftStorageKey(subject, workspaceId, conversationId), draft, { workspaceId, conversationId }, CODEVALANCHE_STUDIO_COMPOSER_DRAFT_PERSISTED_EVENT)
}
export function clearStoredComposerRunDraftState(subject: StudioComposerDraftStorageSubject, workspaceId: string, conversationId: string) {
  clearComposerRunDraftStorage(getComposerDraftStorageKey(subject, workspaceId, conversationId))
}

export function readStoredQueuedPromptsState(
  workspaceId: string,
  conversationId: string,
  fallbackWorkspaceRevision: string,
): StudioChatPromptDraft[] {
  if (typeof window === "undefined") {
    return []
  }
  return readRenamedWebStorageValue({
    storage: resolveCodevalancheWindowWebStorage(),
    key: getQueuedPromptsStorageKey(workspaceId, conversationId),
    validate: (raw) => {
      if (!raw) return null
      try {
        const prompts = normalizeStoredQueuedPrompts(JSON.parse(raw), fallbackWorkspaceRevision, workspaceId)
        return prompts.length > 0 ? prompts : null
      } catch {
        return null
      }
    },
  }) ?? []
}

/**
 * Announced whenever a conversation's composer draft is persisted, which is the
 * moment its selected model can change. Surfaces that display "which agent is
 * this conversation on" — the sidebar rows — subscribe instead of polling
 * localStorage, so the answer stays live without a timer.
 */
export const CODEVALANCHE_STUDIO_COMPOSER_DRAFT_PERSISTED_EVENT = "codevalanche-studio-composer-draft-persisted"

export type CodevalancheStudioComposerDraftPersistedDetail = {
  readonly workspaceId: string
  readonly conversationId: string
  readonly modelId: string
}

export function readCodevalancheStudioComposerDraftPersistedDetail(
  event: Event,
): CodevalancheStudioComposerDraftPersistedDetail | null {
  const detail = (event as CustomEvent<Partial<CodevalancheStudioComposerDraftPersistedDetail>>).detail
  if (typeof detail?.workspaceId !== "string" || typeof detail?.conversationId !== "string") return null
  if (typeof detail.modelId !== "string") return null
  return { workspaceId: detail.workspaceId, conversationId: detail.conversationId, modelId: detail.modelId }
}

export function writeStoredComposerDraftState(
  subject: StudioComposerDraftStorageSubject,
  workspaceId: string,
  conversationId: string,
  draft: StudioChatComposerDraft,
) {
  if (typeof window === "undefined") {
    return
  }
  if (isDeletedConversation(workspaceId, conversationId)) return
  try {
    purgeLegacyComposerDraft(workspaceId, conversationId)
    readStoredComposerRunDraftState(subject, workspaceId, conversationId, "")
    const storage = resolveComposerDraftWebStorage()
    if (!storage) return
    if (!legacyComposerDraftMayReplace(storage.getItem(getComposerDraftStorageKey(subject, workspaceId, conversationId)))) return
    const stored = serializeComposerDraftForStorage(draft)
    storage.setItem(
      getComposerDraftStorageKey(subject, workspaceId, conversationId),
      JSON.stringify(stored),
    )
    window.dispatchEvent(new CustomEvent(
      CODEVALANCHE_STUDIO_COMPOSER_DRAFT_PERSISTED_EVENT,
      { detail: { workspaceId, conversationId, ...describeComposerRunDraftStorageSelection(stored) } },
    ))
  } catch {
    // Draft persistence is best-effort; the live composer state remains authoritative.
  }
}

export function clearStoredComposerDraftState(
  subject: StudioComposerDraftStorageSubject,
  workspaceId: string,
  conversationId: string,
) {
  if (typeof window === "undefined") {
    return
  }
  try {
    purgeLegacyComposerDraft(workspaceId, conversationId)
    readStoredComposerRunDraftState(subject, workspaceId, conversationId, "")
    const storage = resolveComposerDraftWebStorage()
    if (!storage) return
    if (!legacyComposerDraftMayReplace(storage.getItem(getComposerDraftStorageKey(subject, workspaceId, conversationId)))) return
    storage.removeItem(getComposerDraftStorageKey(subject, workspaceId, conversationId))
  } catch {
    // Draft cleanup is best-effort; failed storage access should not block a run.
  }
}

export function normalizeStoredComposerDraft(
  value: unknown,
  fallbackWorkspaceRevision: string,
  /** The project the draft belongs to; it names the server preview of a restored file. */
  workspaceId?: string,
): StudioChatComposerDraft | null {
  if (!value || typeof value !== "object") return null
  if ("selectionState" in value || "unresolvedSelection" in value) return null
  const candidate = value as Partial<StudioChatComposerDraft>
  const id = typeof candidate.id === "string" && candidate.id.trim()
    ? candidate.id
    : buildStudioChatComposerDraftId()
  const attachmentBatchId = typeof candidate.attachmentBatchId === "string" && candidate.attachmentBatchId.trim()
    ? candidate.attachmentBatchId
    : buildStudioChatAttachmentBatchId()
  const workspaceRevision = typeof candidate.workspaceRevision === "string"
    ? normalizeWorkspaceRevisionToken(candidate.workspaceRevision) || ""
    : fallbackWorkspaceRevision
  const modelChoice = candidate.modelChoice === undefined
    ? null
    : CodevalancheModelChoiceSchema.safeParse(candidate.modelChoice)
  if (modelChoice && !modelChoice.success) return null
  const references = normalizeStoredComposerReferenceSpellings(candidate.references)
  if (!references.ok) return null
  const executionContext = candidate.executionContext === undefined ? null : CodevalancheComposerExecutionContextSchema.safeParse(candidate.executionContext)
  if (executionContext && !executionContext.success) return null
  return {
    id,
    body: typeof candidate.body === "string" ? candidate.body : "",
    createdAt: typeof candidate.createdAt === "string" ? candidate.createdAt : new Date().toISOString(),
    updatedAt: typeof candidate.updatedAt === "string" ? candidate.updatedAt : new Date().toISOString(),
    ...(readStudioComposerContentIntent(candidate.contentIntent) ? { contentIntent: candidate.contentIntent } : {}),
    // Live bug #1: the clear's revision survives, or an emptied draft reads as "no draft" again.
    ...(typeof candidate.clearedAt === "string" && Number.isFinite(Date.parse(candidate.clearedAt)) ? { clearedAt: candidate.clearedAt } : {}),
    // An explicitly persisted empty token means the draft's revision is
    // unknown. It must not be rebound to the current revision during restore.
    workspaceRevision,
    attachments: Array.isArray(candidate.attachments)
      ? candidate.attachments.flatMap((attachment) => {
        const normalized = normalizeStoredComposerDraftAttachment(attachment, workspaceId)
        return normalized ? [normalized] : []
      })
      : [],
    attachmentBatchId,
    modelId: typeof candidate.modelId === "string" && candidate.modelId.trim()
      ? candidate.modelId
      : "",
    ...(modelChoice?.success ? { modelChoice: modelChoice.data } : {}),
    ...(executionContext?.success ? { executionContext: executionContext.data } : {}),
    reasoningEffort: normalizeStoredComposerDraftReasoning(candidate.reasoningEffort),
    mode: normalizeStoredComposerDraftMode(candidate.mode),
    ...(typeof candidate.pendingAdmissionKey === "string" && candidate.pendingAdmissionKey.trim()
      ? {
          pendingAdmissionKey: candidate.pendingAdmissionKey.trim(),
          ...(candidate.pendingAdmissionReceipt === true ? { pendingAdmissionReceipt: true as const }
            : typeof candidate.retryAdmittedRunId === "string" && candidate.retryAdmittedRunId.trim() ? { retryAdmittedRunId: candidate.retryAdmittedRunId.trim() } : {}),
          ...(typeof candidate.pendingAdmissionCreatedAt === "string" && Number.isFinite(Date.parse(candidate.pendingAdmissionCreatedAt))
            ? { pendingAdmissionCreatedAt: candidate.pendingAdmissionCreatedAt }
            : {}),
        }
      : {}),
    ...(references.references.length > 0 ? { references: references.references } : {}),
    // OFF can never become ON through rehydration: only the strict literal survives.
  }
}

export function normalizeStoredQueuedPrompts(
  value: unknown,
  fallbackWorkspaceRevision: string,
  workspaceId?: string,
): StudioChatPromptDraft[] {
  if (!Array.isArray(value)) return []
  return value
    .slice(0, STUDIO_CHAT_QUEUED_PROMPT_LIMIT)
    .flatMap((candidate) => {
      const normalized = normalizeStoredQueuedPrompt(candidate, fallbackWorkspaceRevision, workspaceId)
      return normalized ? [normalized] : []
    })
}

export function normalizeStoredComposerDraftMode(value: unknown): CodevalancheWorkspaceAgentRequestMode {
  if (value === "chat" || value === "plan" || value === "write" || value === "evaluate") {
    return value
  }
  return "chat"
}

export function serializeComposerDraftForStorage(draft: StudioChatComposerDraft) {
  return serializePreservedComposerDraftForStorage(draft)
}

export function hasWorkspaceRevisionSensitiveDraftWork(input: {
  agentPrompt: string
  pendingAttachmentCount: number
  pendingPromptCreatedAt: string | null
  queuedPromptCount: number
}) {
  return Boolean(input.agentPrompt.trim()) ||
    input.pendingAttachmentCount > 0 ||
    input.queuedPromptCount > 0 ||
    Boolean(input.pendingPromptCreatedAt)
}

export function isOlderWorkspaceRevisionObservation(nextUpdatedAt: string, latestUpdatedAt: string) {
  const nextTimestamp = Date.parse(nextUpdatedAt)
  const latestTimestamp = Date.parse(latestUpdatedAt)
  if (!Number.isFinite(nextTimestamp) || !Number.isFinite(latestTimestamp)) {
    return false
  }
  return nextTimestamp < latestTimestamp
}

export function normalizeWorkspaceRevisionToken(revision: string | null | undefined) {
  const normalized = revision?.trim()
  return normalized || null
}

/**
 * The composer's files after a saved draft is restored over a composer that
 * may already be showing some.
 *
 * The restore runs on every return to a conversation and on every change of
 * model authority (settings), and it used to REPLACE the list with the saved
 * copy. The saved copy holds only uploaded files, so a chip still uploading
 * vanished and an uploaded one was swapped for its stored copy (owner, 9 Oct
 * 2026). A chip on screen is the newer truth: it wins over its saved copy
 * (same `localId`, or same server id), saved files the screen does not show
 * come back, and a chip only the screen has is kept.
 *
 * `composer` is what the chip strip shows. `draft` is what the saved draft
 * holds: the same list without the RUNNING turn's own files, which the saved
 * draft lets go of at admission (`releaseAgentChatSubmittedAttachments`) so a
 * reload cannot send them a second time.
 */
export function mergeRestoredComposerDraftAttachments(input: {
  readonly restored: readonly StudioChatPendingAttachment[]
  readonly restoredBatchId: string
  readonly live: readonly StudioChatPendingAttachment[]
  readonly liveBatchId: string
  /** The files the running turn was started with, if a turn is running. */
  readonly runningTurn?: readonly Pick<StudioChatPendingAttachment, "localId">[] | null
}): { composer: StudioChatPendingAttachment[]; draft: StudioChatPendingAttachment[]; attachmentBatchId: string } {
  const runningTurn = new Set((input.runningTurn ?? []).map((attachment) => attachment.localId))
  const composer = mergeRestoredAttachmentLists(input.restored, input.live)
  const draft = runningTurn.size === 0 ? composer : composer.filter((attachment) => !runningTurn.has(attachment.localId))
  // A kept chip was uploaded into the live batch, and the server resolves a
  // file only in its own batch: a fresh batch would orphan it.
  const liveLocalIds = new Set(input.live.map((attachment) => attachment.localId))
  const keepsLiveFile = draft.some((attachment) => liveLocalIds.has(attachment.localId))
  return {
    composer,
    draft,
    attachmentBatchId: keepsLiveFile && input.liveBatchId ? input.liveBatchId : input.restoredBatchId,
  }
}

function mergeRestoredAttachmentLists(
  restoredAttachments: readonly StudioChatPendingAttachment[],
  liveAttachments: readonly StudioChatPendingAttachment[],
): StudioChatPendingAttachment[] {
  if (liveAttachments.length === 0) return [...restoredAttachments]
  const liveByLocalId = new Map(liveAttachments.map((attachment) => [attachment.localId, attachment]))
  const liveServerIds = new Set(liveAttachments.flatMap((attachment) => attachment.id ? [attachment.id] : []))
  const merged: StudioChatPendingAttachment[] = []
  const placed = new Set<string>()
  for (const restored of restoredAttachments) {
    const live = liveByLocalId.get(restored.localId)
    if (live) {
      merged.push(live)
      placed.add(live.localId)
      continue
    }
    if (restored.id && liveServerIds.has(restored.id)) continue
    merged.push(restored)
  }
  for (const live of liveAttachments) {
    if (!placed.has(live.localId)) merged.push(live)
  }
  return merged
}

function purgeLegacyComposerDraft(workspaceId: string, conversationId: string) {
  const suffix = `${workspaceId}:${conversationId}`
  // The v1 draft shape is not readable by the v2 normalizer under either
  // spelling, so both the current and the pre-rename v1 keys are dropped.
  window.localStorage.removeItem(`${LEGACY_STUDIO_CHAT_CONVERSATION_DRAFT_STORAGE_PREFIX}${suffix}`)
  const renamedV1Prefix = resolveCodevalancheLegacyWebStorageKey(
    LEGACY_STUDIO_CHAT_CONVERSATION_DRAFT_STORAGE_PREFIX,
  )
  if (renamedV1Prefix) window.localStorage.removeItem(`${renamedV1Prefix}${suffix}`)
}

const deletedConversations = new Set<string>()
function isDeletedConversation(workspaceId: string, conversationId: string) {
  return deletedConversations.has(JSON.stringify([workspaceId, conversationId]))
}

/**
 * Delete chat is permanent (Maintainer, 24 Nov 2026, drum-25 on 1.1.75): the words
 * typed in a deleted chat and never sent also leave this window's storage,
 * for every signed-in subject, with its queued prompts. A composer save still
 * on its way for that chat is dropped for the rest of this window's life.
 * Returns how many stored entries went.
 */
export function forgetDeletedConversationComposerDrafts(workspaceId: string, conversationId: string): number {
  deletedConversations.add(JSON.stringify([workspaceId, conversationId]))
  if (typeof window === "undefined") return 0
  try {
    const suffix = `:${encodeURIComponent(workspaceId)}:${encodeURIComponent(conversationId)}`
    const queued = getQueuedPromptsStorageKey(workspaceId, conversationId)
    let removed = 0
    for (const storage of [resolveComposerDraftWebStorage(), window.localStorage, window.sessionStorage]) {
      if (!storage) continue
      const doomed: string[] = []
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index)
        if (!key) continue
        if ((key.startsWith(STUDIO_CHAT_CONVERSATION_DRAFT_STORAGE_PREFIX) && key.endsWith(suffix)) || key === queued) doomed.push(key)
      }
      for (const key of doomed) storage.removeItem(key)
      removed += doomed.length
    }
    purgeLegacyComposerDraft(workspaceId, conversationId)
    return removed
  } catch {
    return 0
  }
}

export function clearStoredQueuedPromptsState(workspaceId: string, conversationId: string) {
  if (typeof window === "undefined") {
    return
  }
  try {
    readStoredQueuedRunPromptsState(workspaceId, conversationId, "")
    if (!legacyQueuedDraftsMayClear(window.localStorage.getItem(getQueuedPromptsStorageKey(workspaceId, conversationId)))) return
    window.localStorage.removeItem(getQueuedPromptsStorageKey(workspaceId, conversationId))
  } catch {
    // Queue cleanup is best-effort; failed storage access should not block chat.
  }
}

function normalizeStoredQueuedPrompt(
  value: unknown,
  fallbackWorkspaceRevision: string,
  workspaceId?: string,
): StudioChatPromptDraft | null {
  if (!value || typeof value !== "object") return null
  const candidate = value as Partial<StudioChatPromptDraft>
  if (typeof candidate.body !== "string" || !candidate.body.trim()) return null
  const modelChoice = candidate.modelChoice === undefined
    ? null
    : CodevalancheModelChoiceSchema.safeParse(candidate.modelChoice)
  if (modelChoice && !modelChoice.success) return null
  const references = normalizeStoredComposerReferenceSpellings(candidate.references)
  if (!references.ok) return null
  const executionContext = candidate.executionContext === undefined ? null : CodevalancheComposerExecutionContextSchema.safeParse(candidate.executionContext)
  if (executionContext && !executionContext.success) return null
  const nativeParameterIntent = normalizeStoredQueuedNativeParameterIntent(candidate)
  if (!nativeParameterIntent.ok) return null
  return {
    id: typeof candidate.id === "string" && candidate.id.trim()
      ? candidate.id
      : buildStudioChatPromptDraftId(),
    conversationId: typeof candidate.conversationId === "string" ? candidate.conversationId : undefined,
    body: candidate.body,
    displayBody: typeof candidate.displayBody === "string" ? candidate.displayBody : undefined,
    createdAt: typeof candidate.createdAt === "string" ? candidate.createdAt : new Date().toISOString(),
    workspaceRevision: normalizeWorkspaceRevisionToken(candidate.workspaceRevision) || fallbackWorkspaceRevision,
    attachments: Array.isArray(candidate.attachments)
      ? candidate.attachments.flatMap((attachment) => {
        const normalized = normalizeStoredComposerDraftAttachment(attachment, workspaceId)
        return normalized ? [normalized] : []
      })
      : [],
    modelId: typeof candidate.modelId === "string" && candidate.modelId.trim()
      ? candidate.modelId
      : "",
    ...(modelChoice?.success ? { modelChoice: modelChoice.data } : {}),
    ...(executionContext?.success ? { executionContext: executionContext.data } : {}),
    ...nativeParameterIntent.value,
    reasoningEffort: normalizeStoredComposerDraftReasoning(candidate.reasoningEffort),
    mode: normalizeStoredComposerDraftMode(candidate.mode),
    attachmentBatchId: typeof candidate.attachmentBatchId === "string" ? candidate.attachmentBatchId : undefined,
    replaceRunId: typeof candidate.replaceRunId === "string" ? candidate.replaceRunId : null,
    ...(references.references.length > 0 ? { references: references.references } : {}),
  }
}

function normalizeStoredComposerDraftReasoning(
  value: StudioChatComposerDraft["reasoningEffort"] | unknown,
): ChatModelIntelligenceLevel | null {
  return typeof value === "string" && value.length > 0 && value.length <= 64 && value === value.trim()
    ? value
    : null
}
