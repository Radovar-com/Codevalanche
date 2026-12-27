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
  let body: { waitingEditMoved?: unknown; draftRevision?: unknown; currentDraft?: unknown; ok?: unknown; code?: unknown; composerDrafts?: Record<string, ({ body?: unknown; updatedAt?: unknown } & Record<string, unknown>) | undefined> } | null = null
  try {
    body = await response.json()
  } catch {
    body = null
  }
  if (!response.ok) {
    if (response.status === 409 && body?.code === "studio_composer_draft_conflict") {
      if (typeof body.draftRevision === "string" || body.draftRevision === null) {
        const theirs = StudioUiComposerDraftSchema.safeParse(body.currentDraft)
        const conflict = { key, own: draft, theirs: theirs.success ? theirs.data : null, revision: body.draftRevision }
        if (unconfirmedDraftWrites.get(key)?.draft === draft) draftConflicts.set(key, conflict)
      }
      return "conflict"
    }
    return response.status === 409 && body?.code === STUDIO_COMPOSER_DRAFTS_FULL_CODE ? "full" : "failed"
  }
  if (body?.ok !== true || !body.composerDrafts || typeof body.composerDrafts !== "object") return "failed"
  if (requireMove && body.waitingEditMoved !== true) return "failed"
  const stored = body.composerDrafts[conversationId]
  if (conversationId.includes("#queue-edit:") && (typeof body.draftRevision !== "string"
    || !body.draftRevision.startsWith(stored ? "draft:" : "clear:"))) return "failed"
  const confirmed = (): StudioComposerPersistenceResult => {
    if (typeof body?.draftRevision === "string" || body?.draftRevision === null) draftBaseRevisions.set(key, body.draftRevision)
    return "confirmed"
  }
  // The store orders edits by time. Turned down over the very revision this edit was made on,
  // whose time has not come yet: the clock went back, and the edit is the later one.
  const revision = typeof body.draftRevision === "string" ? body.draftRevision : null
  const behindTheClock = (storedAt: number) => {
    if (revision === null || revision !== base || !(storedAt > Date.now())) return false
    const theirs = StudioUiComposerDraftSchema.safeParse(stored)
    if (unconfirmedDraftWrites.get(key)?.draft === draft) draftConflicts.set(key, { key, own: draft, theirs: theirs.success ? theirs.data : null, revision })
    return true
  }
  if (!draft || isEmptyStudioUiComposerDraft(draft)) {
    if (stored === undefined) return confirmed()
    if (behindTheClock(Date.parse(String(stored.updatedAt)))) return "conflict"
    return typeof stored.updatedAt === "string" && Date.parse(stored.updatedAt) > Date.parse(draft?.updatedAt ?? "") ? "superseded" : "failed"
  }
  if (stored && stored.updatedAt === draft.updatedAt && stored.body === draft.body && sameDraftOptions(stored, draft)) return confirmed()
  if (stored && typeof stored.updatedAt === "string" && Date.parse(stored.updatedAt) >= Date.parse(draft.updatedAt)) {
    if (stored.body === draft.body && sameDraftOptions(stored, draft)) return "superseded"
    const theirs = StudioUiComposerDraftSchema.safeParse(stored)
    if (unconfirmedDraftWrites.get(key)?.draft === draft) draftConflicts.set(key, { key, own: draft, theirs: theirs.success ? theirs.data : null, revision })
    return "conflict"
  }
  if (stored === undefined && behindTheClock(Number(revision?.replace(/^clear:/u, "")))) return "conflict"
  return "failed"
}
