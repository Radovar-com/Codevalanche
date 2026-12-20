import { CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS, codevalancheRouteFetchWithin } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"

// 28 Nov 2026 (Ș3): through the door, so a request the engine never answers ends at 35 s.
const requestRouteWithin = codevalancheRouteFetchWithin(CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS)
/**
 * The renderer's door to the durable Studio UI state.
 *
 * The Tauri shell binds a NEW random loopback origin on every boot, so the
 * renderer's `localStorage` is empty after every restart. It stays as the
 * same-boot cache — it is synchronous, and the composer must restore without
 * waiting for a round trip — but it is no longer the only copy: everything
 * that has to outlive a restart is mirrored to
 * `/api/codevalanche/studio-ui-state` and to the per-workspace route, and read
 * back on mount.
 *
 * Every write here is best-effort and debounced. A failed save must never
 * interrupt typing, so nothing in this module throws to its caller.
 */

import { studioRequest } from "../../../../lib/client-runtime/studioRequest.ts"
import {
  normalizeStudioAppUiStateDocument,
  normalizeStudioUiModelPreference,
  StudioUiComposerDraftSchema,
  isEmptyStudioUiComposerDraft,
  STUDIO_UI_STATE_MAX_SIDEBAR_STATE_CHARS,
  type StudioAppUiStateDocument,
  type StudioUiComposerDraft,
  type StudioUiModelPreference,
  isStudioDurableRendererPreferenceKey,
  STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS,
  type StudioDurableRendererPreferenceKey,
} from "../../../../lib/codevalanche/studio/studioUiStateDocument.ts"
import {
  CODEVALANCHE_DURABLE_RENDERER_PREFERENCE_EVENT,
  type CodevalancheDurableRendererPreferenceAnnouncement,
} from "../../../../lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import { isCodevalancheHarnessDefaultModelId } from "../../../../lib/ai/codevalancheHarnessDefaultModel.ts"
import {
  serializeCodevalancheModelPreference,
  type CodevalancheModelPreference,
} from "../../../../lib/ai/codevalancheModelPreference.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

const STUDIO_APP_UI_STATE_PATH = codevalancheRoutePath("/api/codevalanche/studio-ui-state")

/**
 * How long the composer waits before mirroring a keystroke to disk. Short
 * enough that a crash loses at most a phrase, long enough that a fast typist
 * does not turn every word into a file write.
 *
 * Sabotage probe 1 (27 Nov 2026): the app killed 30-2500 ms after the words
 * were typed came back with an empty box 11 times in 11; at 1 200 ms most of
 * those kills landed before the write had even left. A typist who never
 * pauses is still written at least every `..._MAX_WAIT_MS`.
 */
export const STUDIO_DURABLE_DRAFT_DEBOUNCE_MS = 250
const STUDIO_DURABLE_DRAFT_MAX_WAIT_MS = 1_000

function workspaceUiStatePath(workspaceId: string) {
  return codevalancheRoutePath("/api/codevalanche/workspaces/:param/studio-ui-state", workspaceId)
}

/**
 * The result of ASKING for the app-level document, which is a different
 * question from "what does it hold".
 *
 * `ok: false` means the answer is unknown — the route was unreachable, it
 * answered 5xx, or the read threw. `ok: true` with a null state means the
 * store really holds nothing yet. A caller that is about to OVERWRITE the
 * durable document has to tell those apart: publishing a freshly-initialised
 * default over a document that merely failed to read once destroys the only
 * copy that survives a restart. On Windows that failure is not hypothetical —
 * the atomic publisher's rename opens a short sharing window on the very file
 * the organizer reads, and the store rethrows anything that is not ENOENT or a
 * SyntaxError, which the GET route answers as 500.
 */
type StudioAppUiStateReadResult = {
  ok: boolean
  state: StudioAppUiStateDocument | null
}

async function fetchStudioAppUiStateResult(): Promise<StudioAppUiStateReadResult> {
  if (typeof window === "undefined") return { ok: false, state: null }
  const result = await studioRequest<{ ok?: boolean; studioUiState?: unknown } | null>(STUDIO_APP_UI_STATE_PATH)
  if (!result.ok || !result.body?.ok) return { ok: false, state: null }
  return { ok: true, state: normalizeStudioAppUiStateDocument(result.body.studioUiState) }
}

/**
 * The read for callers that only ever APPLY the durable copy and never
 * republish the whole of it (the shell's collapsed flag, the chat container's
 * model fallback). For them "unknown" and "nothing recorded" both mean "leave
 * the live state alone", so the distinction cannot change what they do.
 */
export async function fetchStudioAppUiState(): Promise<StudioAppUiStateDocument | null> {
  return (await fetchStudioAppUiStateResult()).state
}

export type StudioSidebarOrganizerHydration = {
  serialized: string | null
  durableWritesAllowed: boolean
}

/**
 * The sidebar organizer's mount question, answered in one place because the
 * organizer is the one surface that reads the durable document and then writes
 * the WHOLE of it back on every change.
 *
 * `durableWritesAllowed` is false whenever the read did not succeed. The
 * organizer then keeps working for this boot out of `localStorage` and simply
 * does not touch the durable copy — the only behaviour that cannot lose the
 * user's groups to one transient read failure.
 *
 * The answer is remembered for the boot, and that is not an optimisation. The
 * sidebar is mounted more than once per boot — the shell drops it 220 ms after
 * it is collapsed and mounts it again on expand, and the start rail mounts a
 * second instance — so "did a read succeed" has to be a fact about the RENDERER
 * rather than about one mount. A SUCCESS is kept, so every later mount shares
 * the one answer instead of racing a fresh read against this boot's edits. A
 * FAILURE is not kept as a verdict: it is forgotten so the next mount asks
 * again, and until one succeeds nothing here reports that the durable document
 * may be overwritten.
 */
let sidebarOrganizerHydration: Promise<StudioSidebarOrganizerHydration> | null = null

export function hydrateStudioAppSidebarOrganizerState(): Promise<StudioSidebarOrganizerHydration> {
  if (sidebarOrganizerHydration) return sidebarOrganizerHydration
  const pending = fetchStudioAppUiStateResult().then((read) => {
    if (!read.ok) sidebarOrganizerHydration = null
    return {
      serialized: read.ok ? read.state?.sidebarOrganizerState ?? null : null,
      durableWritesAllowed: read.ok,
    }
  })
  sidebarOrganizerHydration = pending
  return pending
}

export type StudioSidebarOrganizerHydrationDecision = {
  /** The durable document to seed the cache from, or null to leave it alone. */
  seed: string | null
  /** Whether the in-memory state may be written to `localStorage`. */
  mirrorAllowed: boolean
  /** Whether it may be published over the durable document. */
  publishAllowed: boolean
}

/**
 * What one mount may do with the organizer state — decided here, as data,
 * because getting it wrong costs the user every group they ever made.
 *
 * - SEED only into an empty cache. After a restart the loopback origin is new,
 *   so the cache is empty while the document on disk holds the truth. A later
 *   mount in the same boot finds a cache and must not be handed the read's
 *   older copy over this boot's edits.
 * - MIRROR only a state that is the user's OWN: the cache already held it, or
 *   the read said what disk holds. With neither, the state is a
 *   freshly-initialised default, and writing that to the cache would hand the
 *   next mount an entry it cannot tell from the real thing — which is exactly
 *   how one failed read used to end up published over the durable document.
 * - PUBLISH only after a read that SUCCEEDED. A failed read says nothing about
 *   what is on disk, and a cache entry says what this boot is working from,
 *   never whether the durable copy may be overwritten.
 */
export function decideStudioSidebarOrganizerHydration(input: {
  cachedEntry: string | null
  serialized: string | null
  durableWritesAllowed: boolean
}): StudioSidebarOrganizerHydrationDecision {
  const cacheHoldsUserState = input.cachedEntry !== null
  return {
    seed: cacheHoldsUserState ? null : input.serialized,
    mirrorAllowed: cacheHoldsUserState || input.durableWritesAllowed,
    publishAllowed: input.durableWritesAllowed,
  }
}

/**
 * Test seam: forgets the boot's remembered read. A renderer loads this module
 * once and never calls this.
 */
export function resetStudioDurableUiStateBootReadForTests() {
  sidebarOrganizerHydration = null
}

export async function fetchStudioWorkspaceComposerDraft(input: {
  workspaceId: string
  conversationId: string
}): Promise<(StudioUiComposerDraft & { needsScopedModelChoice?: boolean }) | null> {
  if (typeof window === "undefined") return null
  const key = draftWriteKey(input.workspaceId, input.conversationId)
  const intent = draftWriteIntents.get(key)
  if (intent) return intent.draft && !isEmptyStudioUiComposerDraft(intent.draft) ? intent.draft : null
  const read = { changed: false, draft: null as StudioUiComposerDraft | null }
  const reads = activeDraftReads.get(key) ?? new Set<typeof read>()
  reads.add(read)
  activeDraftReads.set(key, reads)
  try {
    const result = await studioRequest<{ ok?: boolean; composerDrafts?: Record<string, unknown>; unresolvedDraftChoices?: unknown; draftRevision?: unknown } | null>(
      workspaceUiStatePath(input.workspaceId) + '?conversationId=' + encodeURIComponent(input.conversationId),
    )
    if (read.changed) return read.draft
    if (!result.ok || !result.body?.ok) return null
    if (typeof result.body.draftRevision === "string" || result.body.draftRevision === null) {
      draftBaseRevisions.set(key, result.body.draftRevision)
    }
    const parsed = StudioUiComposerDraftSchema.safeParse(result.body.composerDrafts?.[input.conversationId])
    if (!parsed.success) return null
    return Array.isArray(result.body.unresolvedDraftChoices) && result.body.unresolvedDraftChoices.includes(input.conversationId)
      ? { ...parsed.data, needsScopedModelChoice: true } : parsed.data
  } finally {
    reads.delete(read)
    if (reads.size === 0) activeDraftReads.delete(key)
  }
}

/**
 * Mirrors the last model chosen ANYWHERE. Written on the same event that
 * writes the localStorage cache, so the two never disagree for longer than one
 * request.
 */
export function saveStudioAppLastModelPreference(preference: StudioUiModelPreference | null) {
  const normalized = preference === null ? null : normalizeStudioUiModelPreference(preference)
  if (preference !== null && !normalized) return
  // This client has no locked current document. The authority distinguishes
  // historical effort edits from new defaults; keep their original bytes.
  if (preference && normalized && isCodevalancheHarnessDefaultModelId(preference.modelId)) {
    normalized.modelId = preference.modelId
  }
  void patchStudioAppUiState({ lastModelPreference: normalized })
}

/** The canonical companion retains model-less intent without inventing an ID. */
export function saveStudioAppLastModelChoicePreference(preference: CodevalancheModelPreference | null) {
  try {
    const normalized = preference === null ? null : serializeCodevalancheModelPreference(preference)
    void patchStudioAppUiState({ lastModelChoicePreference: normalized })
  } catch {
    // Invalid descriptive intent is not a preference to publish.
  }
}

let sidebarCollapsedWrites: Promise<void> | null = null

export function saveStudioAppSidebarCollapsed(sidebarCollapsed: boolean | null) {
  const send = () => patchStudioAppUiState({ sidebarCollapsed })
  const write = sidebarCollapsedWrites ? sidebarCollapsedWrites.then(send) : send()
  // Recover the chain even when an earlier transport failed; other preferences
  // keep their own writer and cannot be overwritten by this one-field patch.
  const outstanding = write.then(() => undefined, () => undefined)
  sidebarCollapsedWrites = outstanding
  void outstanding.then(() => {
    if (sidebarCollapsedWrites === outstanding) sidebarCollapsedWrites = null
  })
}

/**
 * The sidebar organizer document, mirrored as the same opaque JSON string the
 * renderer writes to `localStorage`. The organizer's own parser stays the only
 * thing that understands its shape.
 */
let sidebarOrganizerWrites: Promise<void> | null = null

/** Both organizer writers replace one opaque document; preserve their invocation order. */
function queueSidebarOrganizerWrite<T>(send: () => Promise<T>): Promise<T> {
  const write = sidebarOrganizerWrites ? sidebarOrganizerWrites.then(send) : send()
  const outstanding = write.then(() => undefined, () => undefined)
  sidebarOrganizerWrites = outstanding
  void outstanding.then(() => {
    if (sidebarOrganizerWrites === outstanding) sidebarOrganizerWrites = null
  })
  return write
}

export function saveStudioAppSidebarOrganizerState(serialized: string | null) {
  if (serialized !== null && serialized.length > STUDIO_UI_STATE_MAX_SIDEBAR_STATE_CHARS) return
  void queueSidebarOrganizerWrite(() => patchStudioAppUiState({ sidebarOrganizerState: serialized }))
}

/**
 * The CONFIRMED form, for a change the user must be able to trust (owner
 * report 5: a dragged order). True only when the store answered that it wrote
 * the document; anything else -- over the cap, a refusal, a lost request -- is
 * false, and the caller does not show the change as saved.
 */
export async function saveStudioAppSidebarOrganizerStateConfirmed(serialized: string): Promise<boolean> {
  if (typeof window === "undefined" || serialized.length > STUDIO_UI_STATE_MAX_SIDEBAR_STATE_CHARS) return false
  return queueSidebarOrganizerWrite(async () => {
    const result = await studioRequest<{ ok?: boolean; studioUiState?: { sidebarOrganizerState?: unknown } } | null>(
      STUDIO_APP_UI_STATE_PATH, { method: "PATCH", json: { sidebarOrganizerState: serialized } })
    return result.ok && result.body?.ok === true && result.body.studioUiState?.sidebarOrganizerState === serialized
  })
}

/**
 * `keepalive` is what lets a request outlive the document that started it, and
 * the Fetch standard pays for that with a HARD 64 KiB cap on the body: above
 * it the request is rejected with a network error before a byte leaves the
 * renderer, and every write here swallows rejections by design. A 200 000-char
 * organizer document or a 120 000-char draft — both inside this store's own
 * caps — would therefore have been silently never persisted while the
 * `localStorage` copy made it look saved until the next restart.
 *
 * So keepalive is now asked for ONLY on the teardown flush, where the request
 * has to outlive the page, and only when the body actually fits under the cap.
 * Every ordinary write is a plain fetch with no size limit at all.
 */
const STUDIO_DURABLE_KEEPALIVE_MAX_BODY_BYTES = 60_000

function keepaliveFits(body: string) {
  const bytes = typeof TextEncoder === "undefined"
    // No encoder (a bare test realm): assume the worst case for UTF-8.
    ? body.length * 3
    : new TextEncoder().encode(body).length
  return bytes <= STUDIO_DURABLE_KEEPALIVE_MAX_BODY_BYTES
}

function durableWriteInit(body: string, teardown: boolean): RequestInit {
  const init: RequestInit = {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body,
    // Probe T03: the words go ahead of the reads queued for the six connections.
    priority: "high",
  }
  if (teardown && keepaliveFits(body)) init.keepalive = true
  return init
}

async function patchStudioAppUiState(patch: Record<string, unknown>) {
  if (typeof window === "undefined") return
  // Best effort: the localStorage cache still answers for this boot.
  await studioRequest(STUDIO_APP_UI_STATE_PATH, { method: "PATCH", json: patch, parse: "none" })
}

/**
 * Audit UI-04 (26 Sep 2026): THE DURABLE RENDERER PREFERENCES.
 *
 * Appearance, Activity Inbox settings, analytics consent, update "Later" and
 * the release What's New last announced were kept only in this boot's
 * `localStorage`. Their writers now announce each stored value
 * (`announceCodevalancheDurableRendererPreference`); this keeps the listed ones
 * in the app-level document, coalesced for a moment so a slider is not a
 * request per step, and sends what is pending when the page goes away. The
 * Studio layout puts them back at the next boot
 * (`CodevalancheDurableRendererPreferencesSeed`). Returns the uninstall.
 */
const STUDIO_DURABLE_RENDERER_PREFERENCE_DEBOUNCE_MS = 400

let rendererPreferenceWrites: Promise<void> | null = null
let flushRendererPreferences: (() => Promise<void>) | null = null

/** Finish the current PATCH and send any debounced preferences before a confirmed desktop quit. */
function flushStudioDurableRendererPreferencesBeforeQuit(): Promise<void> {
  return flushRendererPreferences?.() ?? rendererPreferenceWrites ?? Promise.resolve()
}

export function installStudioDurableRendererPreferencesMirror(): () => void {
  if (typeof window === "undefined") return () => {}
  let pending: Partial<Record<StudioDurableRendererPreferenceKey, string | null>> = {}
  let timer: ReturnType<typeof setTimeout> | null = null
  const flush = (teardown: boolean): Promise<void> => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
    if (Object.keys(pending).length === 0) return rendererPreferenceWrites ?? Promise.resolve()
    const body = JSON.stringify({ rendererPreferences: pending })
    pending = {}
    const send = (): Promise<void> => {
      try {
        return Promise.resolve(requestRouteWithin(STUDIO_APP_UI_STATE_PATH, durableWriteInit(body, teardown)))
          .then(() => undefined, () => undefined)
      } catch {
        // Best effort: the localStorage copy still answers for this boot.
        return Promise.resolve()
      }
    }
    // pagehide cannot wait for another request: start its keepalive fetch now.
    // A confirmed desktop quit uses the ordered, awaited path above instead.
    const previous = rendererPreferenceWrites
    const write = teardown ? send() : previous ? previous.then(send) : send()
    const outstanding = teardown && previous ? Promise.all([previous, write]).then(() => undefined) : write
    rendererPreferenceWrites = outstanding
    void outstanding.then(() => {
      if (rendererPreferenceWrites === outstanding) rendererPreferenceWrites = null
    })
    return outstanding
  }
  const onAnnounce = (event: Event) => {
    const detail = (event as CustomEvent<CodevalancheDurableRendererPreferenceAnnouncement>).detail
    if (!detail || !isStudioDurableRendererPreferenceKey(detail.key)) return
    if (detail.value !== null && (typeof detail.value !== "string" || detail.value.length > STUDIO_UI_STATE_MAX_RENDERER_PREFERENCE_CHARS)) return
    pending[detail.key] = detail.value
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => { void flush(false) }, STUDIO_DURABLE_RENDERER_PREFERENCE_DEBOUNCE_MS)
  }
  const onPageHide = () => { void flush(true) }
  const flushBeforeQuit = () => flush(false)
  flushRendererPreferences = flushBeforeQuit
  const target = window
  target.addEventListener(CODEVALANCHE_DURABLE_RENDERER_PREFERENCE_EVENT, onAnnounce)
  target.addEventListener("pagehide", onPageHide)
  return () => {
    target.removeEventListener(CODEVALANCHE_DURABLE_RENDERER_PREFERENCE_EVENT, onAnnounce)
    target.removeEventListener("pagehide", onPageHide)
    if (flushRendererPreferences === flushBeforeQuit) flushRendererPreferences = null
    void flush(false)
  }
}

type PendingDraftWrite = {
  timer: ReturnType<typeof setTimeout>
  /** When the oldest unwritten edit of this run of edits was made. */
  firstAtMs: number
  workspaceId: string
  conversationId: string
  draft: StudioUiComposerDraft | null
}

const pendingDraftWrites = new Map<string, PendingDraftWrite>()
const draftWriteIntents = new Map<string, { draft: StudioUiComposerDraft | null }>()
/**
 * Plan fundație A1 (3 Dec 2026): every draft edited in this boot until the
 * store has CONFIRMED its latest revision. A quit is allowed only once this is
 * empty; a 200 for an older request, a refusal or a lost answer leaves the
 * entry here, so the text is sent again on the next attempt.
 */
const unconfirmedDraftWrites = new Map<string, { workspaceId: string; conversationId: string; draft: StudioUiComposerDraft | null }>()
/** Conversations already told that their draft did not fit, until one save fits again. */
const draftsFullAnnounced = new Set<string>()
const draftBaseRevisions = new Map<string, string | null>()
/**
 * Another window saved a newer revision of the same draft. Maintainer (4 Dec 2026):
 * no screen for this, like Codex and Claude: the window that writes
 * last keeps its words, and the quit never stops on it.
 */
type StudioComposerDraftConflict = {
  key: string
  own: StudioUiComposerDraft | null
  theirs: StudioUiComposerDraft | null
  revision: string | null
}
const draftConflicts = new Map<string, StudioComposerDraftConflict>()
/**
 * Astra's review (3 Dec 2026): a draft over the durable cap (120 000
 * characters) is never sent, so it was in no list the quit looks at, and Quit
 * closed with the words gone. Each one holds every quit, with its own message,
 * until the text is shortened or emptied: a second click on the close button
 * is not a choice to lose it.
 */
const draftsTooLongToSave = new Set<string>()

/** Why a draft was not saved, for the one place that tells the person (the quit gate). */
export const CODEVALANCHE_COMPOSER_DRAFT_NOT_SAVED_EVENT = "codevalanche-composer-draft-not-saved"
export type CodevalancheComposerDraftNotSavedReason = "full" | "unconfirmed" | "tooLong"

function announceDraftNotSaved(reason: CodevalancheComposerDraftNotSavedReason) {
  // A realm without events has nobody to tell.
  if (typeof window === "undefined" || typeof CustomEvent !== "function") return
  window.dispatchEvent(new CustomEvent(CODEVALANCHE_COMPOSER_DRAFT_NOT_SAVED_EVENT, { detail: { reason } }))
}

/**
 * The explicit result of one draft write. `confirmed`: the store answered with
 * exactly this revision. `superseded`: it holds a NEWER revision of the same
 * conversation (another window), which this write must not overwrite. `full`:
 * the project's draft storage refused it. `failed`: anything else -- a refusal,
 * a lost or late answer, or a 200 that does not carry this revision.
 */
type DraftSaveOutcome = "confirmed" | "superseded" | "conflict" | "full" | "failed"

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
  const automatic = Object.hasOwn(own, "modelChoice")
  if (automatic !== Object.hasOwn(stored, "modelChoice")) return false
  if (automatic && automaticChoiceIdentity(stored.modelChoice) !== automaticChoiceIdentity(own.modelChoice)) return false
  if (!automatic && (stored.modelId ?? "") !== (own.modelId ?? "")) return false
  return (stored.reasoningEffort ?? null) === (own.reasoningEffort ?? null)
    && (stored.mode ?? "chat") === (own.mode ?? "chat")
    && (stored.workspaceRevision ?? "") === (own.workspaceRevision ?? "")
    && JSON.stringify(stored.references ?? []) === JSON.stringify(own.references ?? [])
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

async function readDraftWriteOutcome(
  response: Response,
  conversationId: string,
  draft: StudioUiComposerDraft | null,
  key: string,
): Promise<DraftSaveOutcome> {
  let body: { draftRevision?: unknown; currentDraft?: unknown; ok?: unknown; code?: unknown; composerDrafts?: Record<string, ({ body?: unknown; updatedAt?: unknown } & Record<string, unknown>) | undefined> } | null = null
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
  const stored = body.composerDrafts[conversationId]
  const confirmed = (): DraftSaveOutcome => {
    if (typeof body?.draftRevision === "string" || body?.draftRevision === null) draftBaseRevisions.set(key, body.draftRevision)
    return "confirmed"
  }
  if (!draft || isEmptyStudioUiComposerDraft(draft)) {
    if (stored === undefined) return confirmed()
    return typeof stored.updatedAt === "string" && Date.parse(stored.updatedAt) > Date.parse(draft?.updatedAt ?? "") ? "superseded" : "failed"
  }
  if (stored && stored.updatedAt === draft.updatedAt && stored.body === draft.body && sameDraftOptions(stored, draft)) return confirmed()
  if (stored && typeof stored.updatedAt === "string" && Date.parse(stored.updatedAt) >= Date.parse(draft.updatedAt)) {
    if (stored.body === draft.body && sameDraftOptions(stored, draft)) return "superseded"
    const theirs = StudioUiComposerDraftSchema.safeParse(stored)
    const revision = typeof body.draftRevision === "string" ? body.draftRevision : null
    if (unconfirmedDraftWrites.get(key)?.draft === draft) draftConflicts.set(key, { key, own: draft, theirs: theirs.success ? theirs.data : null, revision })
    return "conflict"
  }
  return "failed"
}
const activeDraftReads = new Map<string, Set<{ changed: boolean; draft: StudioUiComposerDraft | null }>>()
const draftWritesInFlight = new Map<string, Promise<void>>()

/**
 * The pending-write map is keyed by workspace AND conversation. The key is
 * built with JSON.stringify rather than by joining on a separator, so no
 * pair of ids can ever spell another pair, and the ids are carried on the
 * entry itself so the flush never has to take a key apart again.
 */
function draftWriteKey(workspaceId: string, conversationId: string) {
  return JSON.stringify([workspaceId, conversationId])
}

/**
 * Debounced per conversation. A `null` draft CLEARS the durable entry, which is
 * what submitting a prompt does — an already-sent prompt must not reappear in
 * the composer after a restart.
 */
export function saveStudioWorkspaceComposerDraft(input: {
  workspaceId: string
  conversationId: string
  draft: StudioUiComposerDraft | null
  debounceMs?: number
  /**
   * COR-Q (proba 1.1.78.6, t03-inainte-confirmare): leave NOW, in the caller's
   * own task, not after a timer. Send uses it: until the run is confirmed the
   * words exist on disk only as this draft, and a kill 30 ms after Send came
   * back with them nowhere while the 250 ms debounce was still waiting.
   */
  immediate?: boolean
}) {
  if (typeof window === "undefined") return
  // Astra's review: a clear is a REVISION with its own time, fixed here. Sent
  // as `null`, the store stamped it with its own clock on every attempt, so a
  // clear retried after a lost answer erased text typed meanwhile in another
  // window.
  const draft = input.draft ?? toStudioUiComposerDraft({ body: "" })
  input = { ...input, draft }
  const key = draftWriteKey(input.workspaceId, input.conversationId)
  draftsTooLongToSave.delete(key)
  draftWriteIntents.set(key, { draft: input.draft })
  unconfirmedDraftWrites.set(key, { workspaceId: input.workspaceId, conversationId: input.conversationId, draft: input.draft })
  for (const read of activeDraftReads.get(key) ?? []) {
    read.changed = true
    read.draft = input.draft && !isEmptyStudioUiComposerDraft(input.draft) ? input.draft : null
  }
  const existing = pendingDraftWrites.get(key)
  if (existing) clearTimeout(existing.timer)
  if (input.immediate) {
    pendingDraftWrites.delete(key)
    // Ordered behind any write already on its way (`draftWritesInFlight`).
    void flushStudioWorkspaceComposerDraft({ workspaceId: input.workspaceId, conversationId: input.conversationId, draft: input.draft })
    return
  }
  const firstAtMs = existing?.firstAtMs ?? Date.now()
  const debounceMs = input.debounceMs ?? STUDIO_DURABLE_DRAFT_DEBOUNCE_MS
  const timer = setTimeout(() => {
    const pending = pendingDraftWrites.get(key)
    pendingDraftWrites.delete(key)
    void flushStudioWorkspaceComposerDraft({
      workspaceId: input.workspaceId,
      conversationId: input.conversationId,
      draft: pending?.draft ?? input.draft,
    })
  }, Math.max(0, Math.min(debounceMs, firstAtMs + STUDIO_DURABLE_DRAFT_MAX_WAIT_MS - Date.now())))
  pendingDraftWrites.set(key, {
    timer,
    firstAtMs,
    workspaceId: input.workspaceId,
    conversationId: input.conversationId,
    draft: input.draft,
  })
}

/** Flush only the proposal just pasted. A different edit retains its own
 * timer and content. The native watch separately checks the stored body. */
export async function flushStudioPullRequestProposal(workspaceId: string, conversationId: string, body: string): Promise<boolean> {
  const key = draftWriteKey(workspaceId, conversationId)
  const entry = unconfirmedDraftWrites.get(key)
  if (!entry) return !draftsTooLongToSave.has(key)
  if (entry.draft?.body !== body) return false
  const pending = pendingDraftWrites.get(key)
  if (pending && pending.draft !== entry.draft) return false
  if (pending) {
    clearTimeout(pending.timer)
    pendingDraftWrites.delete(key)
  }
  const outcome = await flushStudioWorkspaceComposerDraft({ ...entry, writingOverNewer: true })
  return outcome === "confirmed" && !unconfirmedDraftWrites.has(key)
}

async function flushStudioWorkspaceComposerDraft(input: {
  workspaceId: string
  conversationId: string
  draft: StudioUiComposerDraft | null
  teardown?: boolean
  /** Set on the one re-send over another window's newer revision, so it never loops. */
  writingOverNewer?: boolean
}): Promise<DraftSaveOutcome> {
  const key = draftWriteKey(input.workspaceId, input.conversationId)
  const intent = draftWriteIntents.get(key)
  const send = async (): Promise<DraftSaveOutcome> => { try {
    const body = JSON.stringify({
      conversationId: input.conversationId,
      composerDraft: input.draft,
      expectedDraftRevision: draftBaseRevisions.get(key) ?? null,
    })
    const response = await requestRouteWithin(workspaceUiStatePath(input.workspaceId), durableWriteInit(body, input.teardown === true))
    return await readDraftWriteOutcome(response, input.conversationId, input.draft, key)
  } catch {
    // Typing is never interrupted; the outcome says the text is not saved yet.
    return "failed"
  } }
  const previous = draftWritesInFlight.get(key)
  const write = input.teardown ? send() : previous ? previous.then(send, send) : send()
  const settled = write.then(() => undefined)
  draftWritesInFlight.set(key, settled)
  const outcome = await write
  if (draftWritesInFlight.get(key) === settled) draftWritesInFlight.delete(key)
  const settledHere = outcome === "confirmed" || outcome === "superseded"
  // Only the store's answer for THIS revision settles it; an answer for an
  // older request leaves the newer text waiting for its own.
  if (settledHere && unconfirmedDraftWrites.get(key)?.draft === input.draft) unconfirmedDraftWrites.delete(key)
  if (settledHere && draftWriteIntents.get(key) === intent) draftWriteIntents.delete(key)
  const conflict = draftConflicts.get(key)
  if (outcome === "conflict" && !input.writingOverNewer && conflict && conflict.own === input.draft) {
    return writeOverNewerRevision(conflict, input)
  }
  if (outcome === "full") {
    if (!draftsFullAnnounced.has(key)) {
      draftsFullAnnounced.add(key)
      announceDraftNotSaved("full")
    }
  } else if (settledHere) {
    draftsFullAnnounced.delete(key)
    if (!unconfirmedDraftWrites.has(key)) draftConflicts.delete(key)
  }
  return outcome
}

/**
 * Sends every debounced draft immediately. Called when the window is being
 * hidden or torn down: the debounce window is exactly the interval in which a
 * closing window would otherwise drop the last sentence the user typed.
 *
 * This is the ONE path that asks for `keepalive`, and even here only for a
 * body that fits under the standard's 64 KiB cap. A larger draft goes as an
 * ordinary fetch, which the teardown may cut short — a chance of losing the
 * last debounce window, against the certainty of a rejected request.
 */
export function flushPendingStudioDurableWrites() {
  for (const pending of pendingDraftWrites.values()) {
    clearTimeout(pending.timer)
    void flushStudioWorkspaceComposerDraft({
      workspaceId: pending.workspaceId,
      conversationId: pending.conversationId,
      draft: pending.draft,
      teardown: true,
    })
  }
  pendingDraftWrites.clear()
}

/**
 * Before a confirmed desktop quit: every debounced draft is sent as an ordinary
 * request and awaited, with the writes already on their way, together with the
 * renderer preferences. A draft typed in the last quarter second before Quit
 * otherwise left only on `pagehide`, as a keepalive nobody waits for, while the
 * shell was already stopping the server (DRUM-ZI-28n).
 */
/**
 * Plan fundație A1 (3 Dec 2026): the quit's question about the drafts. Sends
 * every debounced draft, waits for the writes already on their way, and sends
 * again every draft whose latest revision the store has not confirmed. True
 * only when every draft edited in this boot is confirmed; the quit gate keeps
 * the window (and the text) otherwise, and a later close asks again.
 */
export async function confirmStudioComposerDraftsBeforeQuit(): Promise<boolean> {
  for (const pending of pendingDraftWrites.values()) clearTimeout(pending.timer)
  pendingDraftWrites.clear()
  const outcomes = await Promise.all([...unconfirmedDraftWrites.values()].map((entry) => flushStudioWorkspaceComposerDraft(entry)))
  if (unconfirmedDraftWrites.size === 0 && draftsTooLongToSave.size === 0) return true
  if (draftsTooLongToSave.size > 0) announceDraftNotSaved("tooLong")
  else if (!outcomes.includes("full")) announceDraftNotSaved("unconfirmed")
  return false
}

/**
 * Last write wins: this window's edit is sent again on the other window's
 * revision, one millisecond after every time either side carries. An edit
 * typed meanwhile is already a newer write of its own and is left to it.
 */
async function writeOverNewerRevision(
  conflict: StudioComposerDraftConflict,
  input: { workspaceId: string; conversationId: string; teardown?: boolean },
): Promise<DraftSaveOutcome> {
  const entry = unconfirmedDraftWrites.get(conflict.key)
  if (!entry || entry.draft !== conflict.own) return "conflict"
  const at = Math.max(Date.now(), Date.parse(conflict.theirs?.updatedAt ?? "") || 0,
    Date.parse(entry.draft?.updatedAt ?? "") || 0, Number(conflict.revision?.replace(/^clear:/u, "")) || 0) + 1
  const draft = entry.draft && { ...entry.draft, updatedAt: new Date(at).toISOString() }
  draftBaseRevisions.set(conflict.key, conflict.revision)
  draftConflicts.delete(conflict.key)
  unconfirmedDraftWrites.set(conflict.key, { ...entry, draft })
  if (draftWriteIntents.get(conflict.key)?.draft === entry.draft) draftWriteIntents.set(conflict.key, { draft })
  return flushStudioWorkspaceComposerDraft({ ...input, draft, writingOverNewer: true })
}

/**
 * The composer holds text the durable store cannot take (over its cap). Any
 * later save of the same conversation (shorter text, a clear) forgets it.
 */
export function noteStudioComposerDraftTooLongToSave(input: { workspaceId: string; conversationId: string }) {
  const key = draftWriteKey(input.workspaceId, input.conversationId)
  const pending = pendingDraftWrites.get(key)
  if (pending) clearTimeout(pending.timer)
  pendingDraftWrites.delete(key)
  // An older revision still waiting for the store must not be confirmed as if it were this text.
  unconfirmedDraftWrites.delete(key)
  draftWriteIntents.delete(key)
  draftsTooLongToSave.add(key)
}

/** Test seam: forgets this boot's draft bookkeeping. */
export function resetStudioComposerDraftWritesForTests() {
  for (const pending of pendingDraftWrites.values()) clearTimeout(pending.timer)
  pendingDraftWrites.clear()
  draftWriteIntents.clear()
  unconfirmedDraftWrites.clear()
  draftsFullAnnounced.clear()
  draftsTooLongToSave.clear()
  draftWritesInFlight.clear()
  draftBaseRevisions.clear()
  draftConflicts.clear()
}

export async function flushStudioDurableWritesBeforeQuit(): Promise<void> {
  const drafts = [...pendingDraftWrites.values()].map((pending) => {
    clearTimeout(pending.timer)
    return flushStudioWorkspaceComposerDraft({
      workspaceId: pending.workspaceId,
      conversationId: pending.conversationId,
      draft: pending.draft,
    })
  })
  pendingDraftWrites.clear()
  await Promise.all([...drafts, ...draftWritesInFlight.values(), flushStudioDurableRendererPreferencesBeforeQuit()])
}

/**
 * Projects the live composer draft onto the durable shape. Pending
 * ATTACHMENTS are deliberately dropped: their bytes live in this renderer and
 * a handle restored on the next boot would point at nothing.
 */
export function toStudioUiComposerDraft(input: {
  body: string
  modelId?: string | null
  modelChoice?: import("../../../../lib/ai/codevalancheProviderContracts.ts").CodevalancheAgentDefaultChoice
  reasoningEffort?: string | null
  mode?: string | null
  executionContext?: import("../../../../lib/codevalanche/workspace/workspaceExecutionContext.ts").CodevalancheComposerExecutionContext
  references?: readonly string[] | null
  workspaceRevision?: string | null
  updatedAt?: string
}): StudioUiComposerDraft | null {
  const parsed = StudioUiComposerDraftSchema.safeParse({
    body: input.body,
    ...(input.modelChoice ? { modelChoice: input.modelChoice } : { modelId: input.modelId ?? "" }),
    reasoningEffort: input.reasoningEffort ?? null,
    mode: input.mode ?? "chat",
    references: input.references ? [...input.references] : [],
    executionContext: input.executionContext,
    workspaceRevision: input.workspaceRevision ?? "",
    updatedAt: input.updatedAt ?? new Date().toISOString(),
  })
  return parsed.success ? parsed.data : null
}
