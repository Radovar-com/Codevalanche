/**
 * The durable session snapshot: what the user had open when Codevalanche stopped.
 *
 * It holds a project, a conversation, the unsent draft, and a POINTER to the
 * run. It deliberately does not hold run state -- the agent event log is the
 * only truth about what a run did, and a second copy of that answer is a second
 * chance to be wrong. `run.observedStatus` exists for the "you were mid-run"
 * label and for nothing else.
 *
 * Decoding is split in two on purpose:
 *
 *   Identity (schemaVersion / revision / savedAt / writerId) is FAIL-CLOSED.
 *   These four fields order writes against each other. A record whose ordering
 *   cannot be trusted must not be restored at all, because a stale write that
 *   looks fresh silently discards newer work.
 *
 *   Payload (project / conversation / draft / run) DEGRADES LOUDLY. Refusing a
 *   whole session because one field rotted would throw away the project and
 *   conversation the user wants back. Each unreadable part is nulled and named
 *   in `degraded` so the surface can say what it lost instead of rendering an
 *   empty session as if nothing had been there.
 */

const CODEVALANCHE_SESSION_SNAPSHOT_SCHEMA_VERSION = 1 as const

/** Bounds are containment, not policy: a corrupt file must not become a heap bomb. */
const MAX_DRAFT_BODY_CHARS = 2_000_000
const MAX_ID_CHARS = 512
const MAX_LIST_ENTRIES = 512

export type CodevalancheSessionProject = {
  readonly workspaceId: string
  readonly workspaceRoot: string
  readonly label: string
}

export type CodevalancheSessionDraft = {
  readonly draftId: string
  readonly body: string
  readonly updatedAt: string
  readonly modelId: string
  readonly mode: string
  /**
   * Attachment identities only. The bytes stay in the attachment store; copying
   * them here would make every autosave proportional to the attachment size.
   */
  readonly attachmentIds: readonly string[]
  /**
   * Canonical composer reference SPELLINGS, round-tripped verbatim so a
   * spelling this build cannot parse is still present to be refused at submit
   * rather than silently deleted from the user's text.
   */
  readonly references: readonly string[]
}

export type CodevalancheSessionRunPointer = {
  readonly runId: string
  /** Display only. Never an input to any recovery decision. */
  readonly observedStatus: string
  readonly correlationId: string | null
  readonly workspaceRoot: string
}

export type CodevalancheSessionSnapshot = {
  readonly schemaVersion: typeof CODEVALANCHE_SESSION_SNAPSHOT_SCHEMA_VERSION
  /** Monotonic per writer. The ordering key for conflict and staleness. */
  readonly revision: number
  readonly savedAt: string
  readonly writerId: string
  /**
   * The profile (tenant) this session belongs to. Profiles share one recovery
   * root, so a restore must never hand one account another account's project
   * pointer. Null on records written before profiles existed, which were all
   * Guest's; the store reads null as the Guest tenant.
   */
  readonly tenantId: string | null
  readonly project: CodevalancheSessionProject | null
  readonly conversationId: string | null
  readonly draft: CodevalancheSessionDraft | null
  readonly run: CodevalancheSessionRunPointer | null
}

export type CodevalancheSessionSnapshotDegradation =
  | "project_unreadable"
  | "conversation_unreadable"
  | "draft_unreadable"
  | "run_unreadable"

type CodevalancheSessionSnapshotRefusal =
  | "not_an_object"
  | "unsupported_schema_version"
  | "invalid_revision"
  | "invalid_saved_at"
  | "invalid_writer_id"

export type CodevalancheSessionSnapshotDecoding =
  | { readonly ok: true; readonly snapshot: CodevalancheSessionSnapshot; readonly degraded: readonly CodevalancheSessionSnapshotDegradation[] }
  | { readonly ok: false; readonly reason: CodevalancheSessionSnapshotRefusal }

export function buildCodevalancheSessionSnapshot(input: {
  revision: number
  savedAt: string
  writerId: string
  tenantId?: string | null
  project: CodevalancheSessionProject | null
  conversationId: string | null
  draft: CodevalancheSessionDraft | null
  run: CodevalancheSessionRunPointer | null
}): CodevalancheSessionSnapshot {
  return {
    schemaVersion: CODEVALANCHE_SESSION_SNAPSHOT_SCHEMA_VERSION,
    revision: input.revision,
    savedAt: input.savedAt,
    writerId: input.writerId,
    tenantId: input.tenantId ?? null,
    project: input.project,
    conversationId: input.conversationId,
    draft: input.draft,
    run: input.run,
  }
}

export function normalizeCodevalancheSessionSnapshot(value: unknown): CodevalancheSessionSnapshotDecoding {
  if (!isPlainObject(value)) return { ok: false, reason: "not_an_object" }
  if (value.schemaVersion !== CODEVALANCHE_SESSION_SNAPSHOT_SCHEMA_VERSION) {
    return { ok: false, reason: "unsupported_schema_version" }
  }
  if (!isNonNegativeInteger(value.revision)) return { ok: false, reason: "invalid_revision" }
  if (!isIsoTimestamp(value.savedAt)) return { ok: false, reason: "invalid_saved_at" }
  const writerId = readBoundedId(value.writerId)
  if (!writerId) return { ok: false, reason: "invalid_writer_id" }

  const degraded: CodevalancheSessionSnapshotDegradation[] = []
  const project = decodePart(value.project, decodeProject)
  if (!project.ok) degraded.push("project_unreadable")
  const conversationId = decodePart<string>(value.conversationId, (raw) => {
    const id = readBoundedId(raw)
    return id ? { ok: true, value: id } : { ok: false }
  })
  if (!conversationId.ok) degraded.push("conversation_unreadable")
  const draft = decodePart(value.draft, decodeDraft)
  if (!draft.ok) degraded.push("draft_unreadable")
  const run = decodePart(value.run, decodeRunPointer)
  if (!run.ok) degraded.push("run_unreadable")

  return {
    ok: true,
    snapshot: buildCodevalancheSessionSnapshot({
      revision: value.revision,
      savedAt: value.savedAt,
      writerId,
      // Not an identity field: a record without one predates profiles and is
      // still a session worth restoring, for the Guest profile only.
      tenantId: readBoundedId(value.tenantId),
      project: project.ok ? project.value : null,
      conversationId: conversationId.ok ? conversationId.value : null,
      draft: draft.ok ? draft.value : null,
      run: run.ok ? run.value : null,
    }),
    degraded,
  }
}

/**
 * Deterministic JSON with sorted keys at every depth. Two encoders that
 * disagree on key order would produce two checksums for one snapshot, which
 * would read as corruption on the next launch.
 */
export function canonicalCodevalancheRecoveryJson(value: unknown): string {
  return JSON.stringify(canonicalize(value))
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (!isPlainObject(value)) return value
  const sorted: Record<string, unknown> = {}
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined) continue
    sorted[key] = canonicalize(value[key])
  }
  return sorted
}

type PartDecoding<T> = { readonly ok: true; readonly value: T } | { readonly ok: false }

/**
 * `null` and a missing key both mean "the user had none of this", which is a
 * readable answer and not a degradation. Anything else that fails to decode is.
 */
function decodePart<T>(raw: unknown, decode: (raw: unknown) => PartDecoding<T>): PartDecoding<T | null> {
  if (raw === undefined || raw === null) return { ok: true, value: null }
  return decode(raw)
}

function decodeProject(raw: unknown): PartDecoding<CodevalancheSessionProject> {
  if (!isPlainObject(raw)) return { ok: false }
  const workspaceId = readBoundedId(raw.workspaceId)
  if (!workspaceId) return { ok: false }
  if (typeof raw.workspaceRoot !== "string") return { ok: false }
  return {
    ok: true,
    value: {
      workspaceId,
      workspaceRoot: raw.workspaceRoot,
      label: typeof raw.label === "string" ? raw.label : "",
    },
  }
}

function decodeDraft(raw: unknown): PartDecoding<CodevalancheSessionDraft> {
  if (!isPlainObject(raw)) return { ok: false }
  // An empty body is real: the user cleared the composer and that is state
  // worth restoring. Only a non-string body is unreadable.
  if (typeof raw.body !== "string" || raw.body.length > MAX_DRAFT_BODY_CHARS) return { ok: false }
  const attachmentIds = readBoundedIdList(raw.attachmentIds)
  if (!attachmentIds) return { ok: false }
  const references = readBoundedStringList(raw.references)
  if (!references) return { ok: false }
  return {
    ok: true,
    value: {
      draftId: readBoundedId(raw.draftId) ?? "",
      body: raw.body,
      updatedAt: isIsoTimestamp(raw.updatedAt) ? raw.updatedAt : "",
      modelId: typeof raw.modelId === "string" ? raw.modelId : "",
      mode: typeof raw.mode === "string" ? raw.mode : "",
      attachmentIds,
      references,
    },
  }
}

function decodeRunPointer(raw: unknown): PartDecoding<CodevalancheSessionRunPointer> {
  if (!isPlainObject(raw)) return { ok: false }
  const runId = readBoundedId(raw.runId)
  if (!runId) return { ok: false }
  if (typeof raw.workspaceRoot !== "string") return { ok: false }
  return {
    ok: true,
    value: {
      runId,
      observedStatus: typeof raw.observedStatus === "string" ? raw.observedStatus : "",
      correlationId: readBoundedId(raw.correlationId) ?? null,
      workspaceRoot: raw.workspaceRoot,
    },
  }
}

function readBoundedId(value: unknown): string | null {
  if (typeof value !== "string") return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_ID_CHARS) return null
  return trimmed
}

function readBoundedIdList(value: unknown): string[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > MAX_LIST_ENTRIES) return null
  const ids: string[] = []
  for (const entry of value) {
    const id = readBoundedId(entry)
    if (!id) return null
    ids.push(id)
  }
  return ids
}

function readBoundedStringList(value: unknown): string[] | null {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > MAX_LIST_ENTRIES) return null
  const entries: string[] = []
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length > MAX_ID_CHARS) return null
    entries.push(entry)
  }
  return entries
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function isIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string") return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}
