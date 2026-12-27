import { DRAFT_FILE_ID_UTF16, DRAFT_FILE_NAME_UTF16 } from "../../../../lib/generated/contracts/wire-constants/wire-constants.ts"
import { StudioUiComposerDraftSchema, isEmptyStudioUiComposerDraft,
  type StudioUiComposerDraft } from "../../../../lib/codevalanche/studio/studioUiStateDocument.ts"

export type StudioComposerDraftConflict = {
  key: string
  own: StudioUiComposerDraft | null
  theirs: StudioUiComposerDraft | null
  revision: string | null
}

type DraftWriteState = {
  draftBaseRevisions: Map<string, string | null>
  draftConflicts: Map<string, StudioComposerDraftConflict>
  unconfirmedDraftWrites: ReadonlyMap<string, { draft: StudioUiComposerDraft | null }>
}

/**
 * The explicit result of one draft write. `confirmed`: the store answered with
 * exactly this revision. `superseded`: it holds a NEWER revision of the same
 * conversation (another window), which this write must not overwrite. `full`:
 * the project's draft storage refused it. `failed`: anything else -- a refusal,
 * a lost or late answer, or a 200 that does not carry this revision.
 */
export type StudioComposerPersistenceResult = "confirmed" | "superseded" | "conflict" | "full" | "failed"

const STUDIO_COMPOSER_DRAFTS_FULL_CODE = "studio_composer_drafts_full"

/** What names an "Automatic" choice: the agent and its connection (the store may drop the rest). */
function automaticChoiceIdentity(value: unknown): string {
  const choice = value !== null && typeof value === "object" ? value as Record<string, unknown> : {}
  return JSON.stringify([choice.kind ?? null, choice.connectionId ?? null, choice.driverId ?? null, choice.harnessId ?? null])
}

/**
 * Audit 4 Dec 2026 (drafts, point 6): the same text and time with ANOTHER model,
 * choice, effort or mode is not this edit. Confirming it let Quit close on a
 * draft whose "Automatic" choice or connection the store had not kept.
 */
function sameDraftOptions(stored: Record<string, unknown>, draft: StudioUiComposerDraft): boolean {
  const own = draft as Record<string, unknown>
  const fileIds = ({ attachments, removedAttachments }: Partial<StudioUiComposerDraft>) =>
    JSON.stringify([attachments?.map((file) => file.id) ?? [], removedAttachments?.ids ?? []])
  const automatic = Object.hasOwn(own, "modelChoice")
  if (automatic !== Object.hasOwn(stored, "modelChoice")) return false
  if (automatic && automaticChoiceIdentity(stored.modelChoice) !== automaticChoiceIdentity(own.modelChoice)) return false
  if (!automatic && (stored.modelId ?? "") !== (own.modelId ?? "")) return false
  return (stored.reasoningEffort ?? null) === (own.reasoningEffort ?? null)
    && (stored.mode ?? "chat") === (own.mode ?? "chat")
    && (stored.workspaceRevision ?? "") === (own.workspaceRevision ?? "")
    && JSON.stringify(stored.references ?? []) === JSON.stringify(own.references ?? [])
    && fileIds(stored) === fileIds(own)
    && sameExecutionContext(stored.executionContext, own.executionContext)
}

function sameExecutionContext(left: unknown, right: unknown): boolean {
  const fields = (value: unknown) => {
    const context = value as StudioUiComposerDraft["executionContext"]
    const env = context?.environment
    return [context?.additionalFolderPaths ?? [], env?.kind ?? null,
      env?.kind === "existing-worktree" ? env.path : null,
      env?.kind === "new-worktree" ? [env.branch, env.startPoint] : null]
  }
  return JSON.stringify(fields(left)) === JSON.stringify(fields(right))
}

export async function inspectStudioDraftWrite(
  { draftBaseRevisions, draftConflicts, unconfirmedDraftWrites }: DraftWriteState,
  response: Response,
  conversationId: string,
  draft: StudioUiComposerDraft | null,
  key: string,
  requireMove = false,
  base?: string | null,
): Promise<StudioComposerPersistenceResult> {
  const record = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value)
  const readDraft = (value: unknown) => {
    if (!record(value)) return null
    // Compare options on the original row, including legacy automatic choices.
    const parsed = StudioUiComposerDraftSchema.safeParse({
      body: value.body, updatedAt: value.updatedAt, references: value.references, executionContext: value.executionContext,
      attachments: value.attachments, removedAttachments: value.removedAttachments,
    })
    if (!parsed.success) return null
    const { attachments, removedAttachments } = parsed.data
    // A tolerant read may omit invalid files. A write must not confirm that loss.
    if (Object.hasOwn(value, "attachments") && !attachments ||
        Object.hasOwn(value, "removedAttachments") && !removedAttachments) return null
    // The native draft file limits count UTF-16 units.
    const tooLong = (id: string) => id.length > DRAFT_FILE_ID_UTF16
    if (attachments?.some(file => file.fileName.length > DRAFT_FILE_NAME_UTF16 ||
      [file.id, file.localId, file.batchId, file.mimeType].some(tooLong)) ||
      removedAttachments && (tooLong(removedAttachments.batchId) || removedAttachments.ids.some(tooLong))) return null
    return { raw: value, updatedAt: parsed.data.updatedAt, text: parsed.data.body }
  }
  const conflict = (value: unknown, revision: string | null): StudioComposerPersistenceResult => {
    const parsed = value === null ? null : StudioUiComposerDraftSchema.safeParse(value)
    if (parsed && !parsed.success) return "failed"
    if (unconfirmedDraftWrites.get(key)?.draft === draft) {
      draftConflicts.set(key, { key, own: draft, theirs: parsed?.data ?? null, revision })
    }
    return "conflict"
  }
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return "failed"
  }
  if (!record(body)) return "failed"
  if (body.workspaceId !== undefined && (typeof body.workspaceId !== "string" || !body.workspaceId ||
    JSON.stringify([body.workspaceId, conversationId]) !== key)) return "failed"
  const revision = body.draftRevision
  const matchesRevision = (present: boolean) => {
    const prefix = present ? "draft:" : "clear:"
    return typeof revision === "string" && revision.startsWith(prefix) && revision.length > prefix.length
  }
  if (!response.ok) {
    if (response.status !== 409 || (body.ok !== undefined && body.ok !== false)) return "failed"
    if (body.code === STUDIO_COMPOSER_DRAFTS_FULL_CODE) return "full"
    if (body.code !== "studio_composer_draft_conflict") return "failed"
    if (!Object.hasOwn(body, "currentDraft")) return revision == null || matchesRevision(false) ? "conflict" : "failed"
    const theirs = readDraft(body.currentDraft)
    if (body.currentDraft !== null && !theirs) return "failed"
    if (!(revision === null && !theirs) && !matchesRevision(!!theirs)) return "failed"
    if (typeof revision !== "string" && revision !== null) return "failed"
    return conflict(body.currentDraft, revision)
  }
  if ((response.status !== undefined && response.status !== 200) || body.ok !== true ||
      "code" in body || "error" in body || "currentDraft" in body || !record(body.composerDrafts)) return "failed"
  if (requireMove && body.waitingEditMoved !== true || "waitingEditMove" in body ||
    body.waitingEditMoved !== undefined && typeof body.waitingEditMoved !== "boolean") return "failed"
  const present = Object.hasOwn(body.composerDrafts, conversationId)
  const stored = present ? readDraft(body.composerDrafts[conversationId]) : null
  if (present && !stored) return "failed"
  if ((conversationId.includes("#queue-edit:") || revision != null) && !matchesRevision(present)) return "failed"
  const confirmed = (): StudioComposerPersistenceResult => {
    if (typeof revision === "string" || revision === null) draftBaseRevisions.set(key, revision)
    return "confirmed"
  }
  // The store orders edits by time. Turned down over the very revision this edit was made on,
  // whose time has not come yet: the clock went back, and the edit is the later one.
  const behindTheClock = (storedAt: number) =>
    typeof revision === "string" && revision === base && storedAt > Date.now() ? conflict(stored?.raw ?? null, revision) : null
  if (!draft || isEmptyStudioUiComposerDraft(draft)) {
    if (!stored) return confirmed()
    const later = behindTheClock(Date.parse(stored.updatedAt))
    if (later) return later
    return Date.parse(stored.updatedAt) > Date.parse(draft?.updatedAt ?? "") ? "superseded" : "failed"
  }
  if (!stored) return behindTheClock(typeof revision === "string" ? Number(revision.replace(/^clear:/u, "")) : NaN) ?? "failed"
  const { updatedAt, text } = stored
  const same = text === draft.body && sameDraftOptions(stored.raw, draft)
  if (updatedAt === draft.updatedAt && same) return confirmed()
  if (Date.parse(updatedAt) >= Date.parse(draft.updatedAt)) {
    if (same) return "superseded"
    return conflict(stored.raw, typeof revision === "string" ? revision : null)
  }
  return "failed"
}
