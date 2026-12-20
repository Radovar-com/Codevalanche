import { readRunEventsQuery, isRunEventsUpstreamAllowed } from "./run-events-query.mjs"

/**
 * Codevalanche Bridge — the route policy (PURE).
 *
 * This is the security boundary of the companion bridge. The bridge is NOT a
 * proxy: it does not forward whatever it receives. It resolves an inbound
 * request against a closed table of known routes and, on a match, produces an
 * explicit description of the single upstream request it is allowed to make.
 * Anything unmatched is a 404.
 *
 * Three properties are load-bearing and each is pinned by a test that fails if
 * the line implementing it is deleted:
 *
 *   1. **Closed upstream set.** Reads pass `isUpstreamRequestAllowed` (GET to
 *      an enumerated set), writes pass `isUpstreamWriteAllowed` (POST to an
 *      enumerated set; #118: PATCH or DELETE on exactly one conversation). There is no code path from the LAN to any other
 *      Codevalanche endpoint. Native harness
 *      policy and approval handling are never mirrored or recreated here.
 *   2. **No passthrough.** The upstream path is *rebuilt* from captured
 *      parameters, never concatenated from the inbound path. A phone cannot
 *      steer the bridge at an arbitrary Codevalanche endpoint via traversal or
 *      encoding tricks, because the inbound path is only ever pattern-matched.
 *   3. **No body passthrough.** A write route's upstream body is *rebuilt* by
 *      its `body` schema from a whitelist of validated fields. Unknown fields
 *      never travel. A native permission carries only `{contractId,value}`;
 *      Codevalanche rebuilds the provider-native object from its own contract.
 */

import * as contracts from "./generated/companionValidators.js"
import { COMPANION_PROMPT_BODY_BYTES, COMPANION_QUEUE_GOAL_ROUTES, buildCompanionRunGoalBinding, isQueueGoalUpstreamReadAllowed, isQueueGoalUpstreamWriteAllowed } from "./policy-queue-goals.mjs"
import { COMPANION_CONVERSATION_ROUTES, companionNativePermissionEnvelope, isConversationControlUpstreamReadAllowed, isConversationControlUpstreamWriteAllowed } from "./policy-conversations.mjs"
import { COMPANION_BRIDGE_PROTOCOL_VERSION as GENERATED_PROTOCOL_VERSION, COMPANION_ATTACHMENT_COUNT_LIMIT, COMPANION_MODEL_CHOICE_FIELDS } from "./generated/companionContracts.js"

/** A run id as Codevalanche mints them; anything else is rejected before upstream. */
const RUN_ID_PATTERN = { test: contracts.validateCompanionRunId }

/** Conversation/model/checkpoint identifiers the phone may reference. */
const OPAQUE_ID_PATTERN = { test: contracts.validateCompanionOpaqueId }

/** Approval identifiers as the kernel mints them. */
const APPROVAL_ID_PATTERN = { test: contracts.validateCompanionApprovalId }

/** Workspace ids as the desktop registry mints them (path segment safe). */
const WORKSPACE_ID_PATTERN = { test: contracts.validateCompanionWorkspaceId }

/** Connection ids as the desktop's provider-connection snapshot mints them. */
const CONNECTION_ID_PATTERN = { test: contracts.validateCompanionConnectionId }

/**
 * The harness vocabulary, mirrored from CodevalancheModelChoiceSchema (wire
 * protocol, not a capability list): the sidecar re-validates selectability
 * with its own registry, so an unknown id here fails closed at BOTH layers.
 */
const HARNESS_IDS = { has: contracts.validateCompanionHarnessId }

/** Native permission contracts the companion catalog is allowed to advertise. */
const NATIVE_PERMISSION_CONTRACT_IDS = { has: contracts.validateCompanionNativePermissionContractId }

/** The longest prompt a phone may submit through the bridge, in characters. */


/**
 * Lot G — G3 (SEC-01): a project root the phone names must be a plain local
 * folder (`C:\dir`, `C:/dir`, `/dir`). A network share (`\\host\share`,
 * `//host/share`), a device or verbatim path (`\\?\…`, `\\.\…`), a
 * drive-relative (`C:dir`) or root-relative (`\dir`) path and a relative one
 * are refused here, before the desktop sees them: resolving such a root is
 * how Windows would reach a host on the network. The desktop applies the same
 * rule again (`isCodevalancheDesktopPlainLocalWorkspaceRoot`), and there a
 * registered network project named exactly as registered still works.
 */
export function isCompanionPlainLocalWorkspaceRoot(value) {
  return contracts.validateCompanionWorkspaceRoot(value)
}

/**
 * Rebuild the body for a companion run start (or resume). Returns
 * `{ok: true, body}` with ONLY whitelisted, validated fields, or
 * `{ok: false, reason}`. Pure; never throws.
 *
 * The validated body is the bridge's INTERNAL representation of what the
 * phone asked for. It never travels upstream verbatim: the server translates
 * it into the desktop-protocol sequence (start → external_agent.run input →
 * run) whose upstream bodies are built by the two protocol builders below.
 */
/**
 * Validate the OPTIONAL exact model/account/harness binding on a run start.
 * The bridge enforces SHAPE (closed fields, bounded patterns); the sidecar is
 * the authority that re-ratifies the binding against its live connection
 * snapshot (CodevalancheModelChoiceSchema + the execution assertion) — so a stale
 * or fabricated binding fails there by name, never silently reroutes.
 * Returns `{ok: true, modelChoice}` (null when absent) or `{ok: false, reason}`.
 */
export function buildCompanionModelChoice(raw) {
  if (raw === undefined || raw === null) return { ok: true, modelChoice: null }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "model_choice_invalid" }
  }
  const known = new Set(COMPANION_MODEL_CHOICE_FIELDS)
  for (const key of Object.keys(raw)) {
    // `options` deliberately does NOT travel from a phone: it is an open
    // record and this wire only carries closed, validated fields.
    if (!known.has(key)) return { ok: false, reason: "model_choice_unknown_field" }
  }
  const connectionId = typeof raw.connectionId === "string" ? raw.connectionId.trim() : ""
  if (!connectionId || !CONNECTION_ID_PATTERN.test(connectionId)) {
    return { ok: false, reason: "model_choice_connection_invalid" }
  }
  const driverId = typeof raw.driverId === "string" ? raw.driverId.trim() : ""
  if (!contracts.validateCompanionModelChoiceDriverId(driverId)) {
    return { ok: false, reason: "model_choice_driver_invalid" }
  }
  const modelId = typeof raw.modelId === "string" ? raw.modelId.trim() : ""
  if (!modelId || !OPAQUE_ID_PATTERN.test(modelId)) {
    return { ok: false, reason: "model_choice_model_invalid" }
  }
  const modelChoice = { connectionId, driverId, modelId }
  if (raw.harnessId !== undefined) {
    if (typeof raw.harnessId !== "string" || !HARNESS_IDS.has(raw.harnessId)) {
      return { ok: false, reason: "model_choice_harness_invalid" }
    }
    modelChoice.harnessId = raw.harnessId
  }
  if (raw.harnessConnectionId !== undefined) {
    const harnessConnectionId = typeof raw.harnessConnectionId === "string" ? raw.harnessConnectionId.trim() : ""
    if (!harnessConnectionId || !CONNECTION_ID_PATTERN.test(harnessConnectionId)) {
      return { ok: false, reason: "model_choice_harness_connection_invalid" }
    }
    modelChoice.harnessConnectionId = harnessConnectionId
  }
  return { ok: true, modelChoice }
}

// ui-1141: the project a phone request is for. Several projects may share one folder, each by its own id; without one the folder alone answers, as before.
const SCOPE_KEYS = "connectionId,harnessId,modelId,workspaceRoot", companionWorkspaceId = (id) => id === undefined || id === null ? { ok: true } : typeof id === "string" && WORKSPACE_ID_PATTERN.test(id) ? { ok: true, id } : { ok: false }
export function buildCompanionRunStartBody(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "body_not_object" }
  }
  const workspaceRoot = typeof raw.workspaceRoot === "string" ? raw.workspaceRoot.trim() : ""
  if (!contracts.validateCompanionWorkspaceRoot(workspaceRoot)) {
    return { ok: false, reason: "workspace_root_invalid" }
  }
  if (!isCompanionPlainLocalWorkspaceRoot(workspaceRoot)) return { ok: false, reason: "workspace_root_invalid" } // Lot G — G3 (SEC-01)

  const resumeRunId = typeof raw.resumeRunId === "string" ? raw.resumeRunId.trim() : ""
  if (resumeRunId) {
    if (!RUN_ID_PATTERN.test(resumeRunId)) return { ok: false, reason: "resume_run_id_invalid" }
    // A resume re-enters an existing run; it carries no prompt and no model.
    return { ok: true, body: { workspaceRoot, resumeRunId } }
  }

  // Quota checkpoints were an artifact of the retired internal agentic loop.
  // The desktop protocol resumes a quota-paused run by its run id, so a phone
  // still holding a checkpoint id gets a TYPED refusal (never a silent start
  // of a duplicate run, never a 404): send `resumeRunId` instead.
  if (raw.quotaCheckpointId !== undefined && raw.quotaCheckpointId !== null) {
    return { ok: false, reason: "quota_checkpoint_resume_retired" }
  }

  const prompt = typeof raw.prompt === "string" ? raw.prompt : ""
  if (!prompt.trim()) return { ok: false, reason: "prompt_required" }
  if (!contracts.validateCompanionRunStartInputPrompt(prompt)) return { ok: false, reason: "prompt_too_long" }
  const modelId = typeof raw.modelId === "string" ? raw.modelId.trim() : ""
  if (!modelId || !OPAQUE_ID_PATTERN.test(modelId)) return { ok: false, reason: "model_id_invalid" }

  const body = {
    workspaceRoot,
    prompt,
    modelId,
    conversationId: null,
  }
  if (raw.admissionKey !== undefined) {
    if (typeof raw.admissionKey !== "string" || !RUN_ID_PATTERN.test(raw.admissionKey)) return { ok: false, reason: "admission_key_invalid" }
    body.admissionKey = raw.admissionKey
  }
  const project = companionWorkspaceId(raw.workspaceId)
  if (!project.ok) return { ok: false, reason: "workspace_id_invalid" }
  if (project.id) body.workspaceId = project.id
  if (typeof raw.conversationId === "string" && raw.conversationId.trim()) {
    const conversationId = raw.conversationId.trim()
    if (!OPAQUE_ID_PATTERN.test(conversationId)) return { ok: false, reason: "conversation_id_invalid" }
    body.conversationId = conversationId
  }
  if (typeof raw.reasoningEffort === "string" && raw.reasoningEffort.trim()) {
    const reasoningEffort = raw.reasoningEffort.trim()
    if (!contracts.validateCompanionRunStartInputReasoningEffort(reasoningEffort)) return { ok: false, reason: "reasoning_effort_invalid" }
    body.reasoningEffort = reasoningEffort
  }
  // The exact account/harness binding, when the phone picked one. Optional —
  // absent keeps today's single-account behavior byte for byte.
  const choice = buildCompanionModelChoice(raw.modelChoice)
  if (!choice.ok) return { ok: false, reason: choice.reason }
  if (choice.modelChoice) body.modelChoice = choice.modelChoice
  if (raw.nativePermission !== undefined && raw.nativePermission !== null) {
    const nativePermission = buildCompanionNativePermission(raw.nativePermission)
    if (!nativePermission.ok) return nativePermission
    body.nativePermission = nativePermission.nativePermission
  }
  // Attachment references, never bytes: the phone uploads first and then names
  // what it uploaded by opaque id. A run start therefore stays a small body,
  // and an id that was never uploaded simply resolves to nothing upstream.
  if (raw.attachmentBatchId !== undefined || raw.attachmentIds !== undefined) {
    const attachmentBatchId = typeof raw.attachmentBatchId === "string" ? raw.attachmentBatchId.trim() : ""
    if (!attachmentBatchId || !BATCH_ID_PATTERN.test(attachmentBatchId)) {
      return { ok: false, reason: "batch_id_invalid" }
    }
    if (!Array.isArray(raw.attachmentIds)) return { ok: false, reason: "attachment_ids_invalid" }
    if (raw.attachmentIds.length > COMPANION_ATTACHMENT_COUNT_LIMIT) {
      return { ok: false, reason: "attachment_ids_over_limit" }
    }
    const attachmentIds = []
    for (const candidate of raw.attachmentIds) {
      if (typeof candidate !== "string" || !ATTACHMENT_ID_PATTERN.test(candidate)) {
        return { ok: false, reason: "attachment_id_invalid" }
      }
      attachmentIds.push(candidate)
    }
    body.attachmentBatchId = attachmentBatchId
    body.attachmentIds = attachmentIds
  }
  if (raw.goal !== undefined && raw.goal !== null) { // #91: the composer's goal binding
    const goal = buildCompanionRunGoalBinding(raw.goal, body.conversationId)
    if (!goal.ok) return goal
    body.goal = goal.goal
  }
  return { ok: true, body }
}

/**
 * Build the upstream body for the desktop-protocol run START (POST
 * /api/codevalanche-desktop/agent/runs) from an already-validated companion body.
 *
 * Mirrors what Codevalanche Studio's own protocol client sends, minus everything
 * the phone has no business supplying:
 *
 *   - `engine` carries only the honest facts (which model, that the user chose
 *     it). The classifier-derived posture fields are optional server-side and
 *     duplicating the classifier here would create a second drifting answer.
 *   - The server mints request ids and resolves the workspace registration and
 *     conversation exactly as it does for Studio.
 */
export function buildCompanionProtocolRunStartBody(body) {
  return {
    ...(body.admissionKey ? { admissionKey: body.admissionKey } : {}),
    acceptedPrompt: body.prompt,
    workspace: {
      id: body.workspaceId || null,
      rootRef: `local:${body.workspaceRoot}`,
      conversationId: body.conversationId || null,
    },
    goal: body.goal || null,
    ...(body.nativePermission ? { nativePermission: body.nativePermission } : {}),
    engine: {
      selectedModelId: body.modelId,
      source: "manual",
      ...(body.reasoningEffort ? { reasoningEffort: body.reasoningEffort } : {}),
      // The exact account/harness binding, exactly as Studio's protocol client
      // sends it: the server re-ratifies it and the run record keeps it
      // immutable (`engine.modelChoice`).
      ...(body.modelChoice ? { modelChoice: body.modelChoice } : {}),
    },
  }
}

/**
 * Build the upstream body for the external-agent dispatch (POST
 * /api/codevalanche-desktop/agent/runs/{runId}/input) from an already-validated
 * companion body plus the server-minted run id.
 *
 * This is the ONE door every model goes through since the internal loop was
 * retired: capability `external_agent.run` on provider `external-agent`.
 * The bridge forwards native run data and the exact selected profile id.
 * It never interprets that id as approval/sandbox settings or selects a default.
 */
export function buildCompanionExternalAgentInputBody(body, runId) {
  return {
    capabilityId: "external_agent.run",
    providerId: "external-agent",
    // Deterministic: one companion start dispatches exactly one external run,
    // so retrying the same orchestration cannot mint a second tool call.
    toolCallId: `companion_external_${runId}`,
    toolInput: {
      workspaceRoot: body.workspaceRoot,
      selectedModelId: body.modelId,
      ...(body.reasoningEffort ? { reasoningEffort: body.reasoningEffort } : {}),
      // The router reads `input.modelChoice.harnessId` for exact harness
      // dispatch, and the per-run account resolution reads `connectionId`.
      ...(body.modelChoice ? { modelChoice: body.modelChoice } : {}),
      ...(body.nativePermission ? { nativePermission: companionNativePermissionEnvelope(body.nativePermission) } : {}),
      prompt: body.prompt,
      displayPrompt: body.prompt,
      ...(body.attachmentBatchId
        ? { attachmentBatchId: body.attachmentBatchId, attachmentIds: body.attachmentIds }
        : {}),
    },
  }
}

/** Read only the contract and selected id from untrusted phone input. */
function buildCompanionNativePermission(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "native_permission_invalid" }
  }
  const { contractId, value } = raw
  if (!contracts.validateCompanionNativePermissionIdentity(raw)) return { ok: false, reason: "native_permission_invalid" }
  return { ok: true, nativePermission: { contractId, value } }
}

/** A client-minted attachment batch id, as the store validates them. */
const BATCH_ID_PATTERN = { test: contracts.validateCompanionAttachmentRequestBatchId }

/** Server-minted attachment ids the phone may reference on a run start. */
const ATTACHMENT_ID_PATTERN = { test: contracts.validateCompanionAttachmentRequestBatchId }

/** The store's own cap; a batch beyond this is refused before it travels. */

/**
 * Rebuild the body for a companion attachment upload.
 *
 * Only the five fields the desktop store accepts travel, and `workspaceRoot`
 * is carried so the desktop can resolve it against its own registry — the
 * phone never names a workspace ID, and nothing it sends can widen where the
 * bytes land. The base64 payload itself is NOT validated here beyond shape:
 * the store owns the MIME allowlist, the size cap, the extension agreement and
 * the magic-byte signature check, and duplicating any of them here would
 * create a second, drifting answer to "what is a valid attachment".
 */
export function buildCompanionAttachmentBody(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "body_not_object" }
  }
  const workspaceRoot = typeof raw.workspaceRoot === "string" ? raw.workspaceRoot.trim() : ""
  if (!contracts.validateCompanionWorkspaceRoot(workspaceRoot)) {
    return { ok: false, reason: "workspace_root_invalid" }
  }
  if (!isCompanionPlainLocalWorkspaceRoot(workspaceRoot)) return { ok: false, reason: "workspace_root_invalid" } // Lot G — G3 (SEC-01)
  const batchId = typeof raw.batchId === "string" ? raw.batchId.trim() : ""
  if (!batchId || !BATCH_ID_PATTERN.test(batchId)) {
    return { ok: false, reason: "batch_id_invalid" }
  }
  const fileName = typeof raw.fileName === "string" ? raw.fileName.trim() : ""
  if (!contracts.validateCompanionAttachmentRequestFileName(fileName)) {
    return { ok: false, reason: "file_name_invalid" }
  }
  const mimeType = typeof raw.mimeType === "string" ? raw.mimeType.trim() : ""
  if (!contracts.validateCompanionAttachmentRequestMimeType(mimeType)) {
    return { ok: false, reason: "mime_type_invalid" }
  }
  const contentBase64 = typeof raw.contentBase64 === "string" ? raw.contentBase64 : ""
  if (!contracts.validateCompanionAttachmentRequestContentBase64(contentBase64)) {
    return { ok: false, reason: "content_required" }
  }
  const project = companionWorkspaceId(raw.workspaceId)
  if (!project.ok) return { ok: false, reason: "workspace_id_invalid" }
  return { ok: true, body: { workspaceRoot, batchId, fileName, mimeType, contentBase64, ...(project.id ? { workspaceId: project.id } : {}) } }
}

/**
 * Rebuild the body for a companion run CANCEL. Two whitelisted fields; the
 * upstream route (`.../cancel`) aborts the active dispatch and asks the kernel
 * for a `request_cancel` — the same door Studio's own Stop button uses.
 */
export function buildCompanionRunCancelBody(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "body_not_object" }
  }
  const body = { autoCancelIfSafe: raw.autoCancelIfSafe === true }
  if (typeof raw.reason === "string" && raw.reason.trim()) {
    const reason = raw.reason.trim()
    if (!contracts.validateCompanionRunCancelRequestReason(reason)) return { ok: false, reason: "cancel_reason_too_long" }
    body.reason = reason
  }
  return { ok: true, body }
}

/** Bounds for a question answer sheet — matches the kernel's own projection. */


/**
 * Rebuild the body for answering the agent's user question. The kernel's
 * contract is `{requestId, answers: Record<questionId, {selectedOptionIds?,
 * freeText?}>}` — every id and every string is bounded and pattern-checked,
 * and unknown fields inside an answer are dropped rather than relayed.
 */
/**
 * The decision words a phone may stamp into a native approval, and the grant
 * each one becomes upstream.
 *
 * #56 (owner, 11 Oct 2026: the phone is a full remote): the harness's third
 * answer — "allow always" — is the phone's too. `allow-always` and
 * `allow-session` both become the desktop's `batch` grant, which reaches
 * `codevalancheDesktopNativeApprovalBridge` as `allow_session`: the same native
 * answer the desktop card gives (Claude Code: its own suggested rules; Codex:
 * `acceptForSession`). Nothing is stored here or on the desktop. The word
 * still comes only from the PATH, so a body cannot raise a once into it.
 */
const COMPANION_NATIVE_APPROVAL_GRANTS = new Map([
  ["allow-once", "auto"],
  ["allow-always", "batch"],
  ["allow-session", "batch"],
  ["deny", "deny"],
])

/**
 * The capability scopes a native approval can carry, exactly as
 * `isCodevalancheDesktopNativeApprovalScope` in
 * `lib/desktop/codevalancheDesktopNativeApprovalBridge.ts` defines them.
 *
 * The scope is NOT decoration and NOT ours to invent: the desktop refuses a
 * decision unless `request.scope === input.scope`, so the scope is the half of
 * the approval's identity that stops an answer to one prompt settling a
 * different one. The phone reads it off the `approval.requested` event and
 * hands it back; a forged one fails closed at the desktop, and an unknown one
 * fails closed here rather than becoming a 400 on someone's phone.
 *
 * `desktop/bridge/__tests__/companion-native-approval-desktop-contract.test.mjs`
 * pins this list against the desktop's own guard, character for character.
 */
const COMPANION_NATIVE_APPROVAL_SCOPES = { has: contracts.validateCompanionNativeApprovalScope }

/**
 * Rebuild the body for a provider-native approval decision.
 *
 * The decision is taken from the PATH (`params.decision`), never from the
 * body: a phone that claims `grant: "batch"` in its JSON is answered with the
 * grant its URL named. The rebuilt body carries exactly two fields, so a
 * forged `scope`, `batched` or `action` cannot ride along.
 *
 * The run half of the identity is enforced upstream — the desktop refuses a
 * decision whose run does not own the approval id — and by `resolveRoute`,
 * which validates `runId` before this builder is ever reached.
 */
/**
 * The wire version BOTH sides speak. Bumped only when a companion message
 * changes shape in a way an older desktop would misread.
 *
 * It is OPTIONAL on the wire on purpose: making it required would brick every
 * already-installed companion the moment this shipped. Absent means "the
 * version before versions existed", which is this one.
 */
export const COMPANION_BRIDGE_PROTOCOL_VERSION = GENERATED_PROTOCOL_VERSION

/**
 * Read an optional `protocolVersion`. Absent is fine; a FUTURE one is refused
 * rather than best-effort accepted, because half-understanding an approval
 * produces a grant nobody authored.
 */
function readCompanionProtocolVersion(raw) {
  if (raw.protocolVersion === undefined) return { ok: true }
  if (
    typeof raw.protocolVersion !== "number"
    || !Number.isInteger(raw.protocolVersion)
    || raw.protocolVersion < 1
  ) {
    return { ok: false, reason: "protocol_version_invalid" }
  }
  if (raw.protocolVersion > COMPANION_BRIDGE_PROTOCOL_VERSION) {
    return {
      ok: false,
      reason: `protocol_version_unsupported:${raw.protocolVersion}>${COMPANION_BRIDGE_PROTOCOL_VERSION}`,
    }
  }
  return { ok: true }
}

/**
 * Which occurrence of the request the phone answered, as Studio sends it. A
 * Projects run refuses an answer without it (409
 * `projects_attention_request_identity_required`), so dropping it here failed
 * every phone answer to a Projects run; an ordinary run ignores it. It can only
 * narrow which request the answer settles, never widen a grant, so a malformed
 * value is dropped like any unknown field and the desktop decides.
 */
function readCompanionRequestOccurrence(raw) {
  return {
    ...(typeof raw.expectedRequestEventRef === "string" && OPAQUE_ID_PATTERN.test(raw.expectedRequestEventRef)
      ? { expectedRequestEventRef: raw.expectedRequestEventRef } : {}),
    ...(Number.isSafeInteger(raw.expectedRequestRevision) && raw.expectedRequestRevision >= 0
      ? { expectedRequestRevision: raw.expectedRequestRevision } : {}),
  }
}

export function buildCompanionNativeApprovalBody(raw, params) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "body_not_object" }
  }
  // Refuse before interpreting anything: a message from a NEWER protocol must
  // not be acted on half-understood.
  //
  // Note what is deliberately NOT done here: enumerating allowed fields. The
  // builder already trims — it constructs a fresh upstream body from the keys it
  // knows — and that trimming is a load-bearing security property, not an
  // oversight. A phone that puts `grant: "batch"` or `decision: "deny"` in the
  // body has it IGNORED because the path parameter is authoritative, which is
  // what stops the phone escalating its own approval. Refusing unknown keys
  // instead would fight that design and hand an attacker a probe oracle for
  // which fields exist. The version is the right place to catch a version gap.
  const version = readCompanionProtocolVersion(raw)
  if (!version.ok) return version
  const grant = COMPANION_NATIVE_APPROVAL_GRANTS.get(params?.decision)
  if (!grant) return { ok: false, reason: "approval_decision_invalid" }
  const approvalId = typeof raw.approvalId === "string" ? raw.approvalId.trim() : ""
  if (!approvalId || !APPROVAL_ID_PATTERN.test(approvalId)) {
    return { ok: false, reason: "approval_id_invalid" }
  }
  if (!COMPANION_NATIVE_APPROVAL_SCOPES.has(raw.scope)) {
    return { ok: false, reason: "approval_scope_invalid" }
  }
  return { ok: true, body: { approvalId, scope: raw.scope, grant, ...readCompanionRequestOccurrence(raw) } }
}

/**
 * n10 V5: the answer to an MCP server's form or link (Codex), in the runtime's
 * own shape `{action, content?}`. The content is the form's flat fields
 * (strings, finite numbers, booleans); the runtime checks them against the
 * card. Anything else is refused, never relayed.
 */
function buildCompanionElicitationAnswer(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  if (!["accept", "decline", "cancel"].includes(raw.action)) return null
  if (raw.content === undefined || raw.content === null) return { action: raw.action }
  if (typeof raw.content !== "object" || Array.isArray(raw.content)) return null
  // An empty field (null) is absent, as the runtime reads it; text is
  // bounded in characters, as the runtime counts it.
  const entries = Object.entries(raw.content).filter(([, value]) => value !== null)
  if (entries.length > 20) return null
  for (const [name, value] of entries) {
    if (!name || name.length > 200) return null
    const fits = typeof value === "boolean"
      || (typeof value === "number" && Number.isFinite(value))
      || (typeof value === "string" && [...value].length <= 16000)
    if (!fits) return null
  }
  return { action: raw.action, content: Object.fromEntries(entries) }
}

export function buildCompanionQuestionAnswerBody(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "body_not_object" }
  }
  const requestId = typeof raw.requestId === "string" ? raw.requestId.trim() : ""
  if (!requestId || !APPROVAL_ID_PATTERN.test(requestId)) {
    return { ok: false, reason: "question_request_id_invalid" }
  }
  if (raw.elicitation !== undefined) {
    const elicitation = raw.answers === undefined ? buildCompanionElicitationAnswer(raw.elicitation) : null
    if (!elicitation) return { ok: false, reason: "elicitation_answer_invalid" }
    return { ok: true, body: { requestId, elicitation, ...readCompanionRequestOccurrence(raw) } }
  }
  const rawAnswers = raw.answers
  if (!rawAnswers || typeof rawAnswers !== "object" || Array.isArray(rawAnswers)) {
    return { ok: false, reason: "question_answers_invalid" }
  }
  const entries = Object.entries(rawAnswers)
  if (!contracts.validateCompanionQuestionAnswers(rawAnswers)
    && ["minProperties", "maxProperties"].includes(contracts.validateCompanionQuestionAnswers.errors?.[0]?.keyword)) {
    return { ok: false, reason: "question_answers_invalid" }
  }
  const answers = {}
  for (const [questionId, rawAnswer] of entries) {
    if (!APPROVAL_ID_PATTERN.test(questionId)) return { ok: false, reason: "question_id_invalid" }
    if (!rawAnswer || typeof rawAnswer !== "object" || Array.isArray(rawAnswer)) {
      return { ok: false, reason: "question_answer_invalid" }
    }
    const answer = {}
    if (rawAnswer.selectedOptionIds !== undefined) {
      if (
        !contracts.validateCompanionQuestionAnswerSelectedOptionIds(rawAnswer.selectedOptionIds)
      ) {
        return { ok: false, reason: "question_answer_invalid" }
      }
      answer.selectedOptionIds = [...rawAnswer.selectedOptionIds]
    }
    if (rawAnswer.freeText !== undefined) {
      if (!contracts.validateCompanionQuestionAnswerFreeText(rawAnswer.freeText)) {
        return { ok: false, reason: "question_answer_invalid" }
      }
      answer.freeText = rawAnswer.freeText
    }
    if (answer.selectedOptionIds === undefined && answer.freeText === undefined) {
      return { ok: false, reason: "question_answer_invalid" }
    }
    answers[questionId] = answer
  }
  return { ok: true, body: { requestId, answers, ...readCompanionRequestOccurrence(raw) } }
}

/**
 * F12: the choice on an INTERRUPTED run (Continue, Verify, Repeat, Stop), as
 * the Studio's row sends it to `/recover`. The phone names the run in the path
 * and the decision here; nothing else travels. The desktop's own executor
 * (`lib/desktop/codevalancheDesktopInterruptedRunChoice.ts`) decides which
 * choices the run can carry, runs at most one attempt per interrupted run and
 * answers a repeated choice with the run that already carries it. A forged
 * `handoffRunId`, `runId` or request `id` is never forwarded, so the phone can
 * neither point the run at another run nor mint the server's request identity.
 */
const COMPANION_RECOVERY_DECISIONS = { has: contracts.validateCompanionRecoveryDecision }

export function buildCompanionRunRecoverBody(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "body_not_object" }
  const version = readCompanionProtocolVersion(raw)
  if (!version.ok) return version
  if (!COMPANION_RECOVERY_DECISIONS.has(raw.decision)) return { ok: false, reason: "recovery_decision_invalid" }
  const body = { decision: raw.decision }
  if (raw.displayPrompt !== undefined && raw.displayPrompt !== null) {
    const displayPrompt = typeof raw.displayPrompt === "string" ? raw.displayPrompt.trim() : ""
    // The desktop's own bound for the words a new run's prompt shows.
    // eslint-disable-next-line no-control-regex
    if (!contracts.validateCompanionRecoveryRequestDisplayPrompt(displayPrompt)) {
      return { ok: false, reason: "recovery_display_prompt_invalid" }
    }
    body.displayPrompt = displayPrompt
  }
  return { ok: true, body }
}

/**
 * The closed route table.
 *
 * `kind` tells the server what to do:
 *   - `bridge`        — answered locally, never touches Codevalanche.
 *   - `upstream`      — one GET against the Codevalanche sidecar.
 *   - `stream`        — a bridge-owned SSE loop that repeatedly performs `upstream`.
 *   - `upstream-write`— one POST against the Codevalanche sidecar, body rebuilt by
 *                       the route's `body` schema.
 *
 * Every device-signature route is open to every paired device: the QR pairing
 * is the authorization. The unauthenticated bridge routes (health, pair) are
 * the front door.
 */
export function buildCompanionVoiceBody(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "body_not_object" }
  if (!contracts.validateCompanionVoicePreference(raw.preference)) return { ok: false, reason: "voice_preference_invalid" }
  if (typeof raw.modelId !== "string" || !OPAQUE_ID_PATTERN.test(raw.modelId)) return { ok: false, reason: "model_id_invalid" }
  const body = { action: raw.action, preference: raw.preference, modelId: raw.modelId }
  if (raw.action === "probe") return { ok: true, body }
  if (raw.action !== "transcribe" || !contracts.validateCompanionVoiceTranscribeDuration(raw.durationMs)) return { ok: false, reason: "voice_duration_invalid" }
  if (!contracts.validateCompanionVoiceTranscribeAudio(raw.contentBase64)) return { ok: false, reason: "voice_audio_invalid" }
  return { ok: true, body: { ...body, durationMs: raw.durationMs, contentBase64: raw.contentBase64 } }
}

function buildCompanionSteerBody(raw) {
  if (!raw || typeof raw !== "object" || !contracts.validateCompanionSteerRequestMessage(raw.message)) return { ok: false, reason: "steer_message_invalid" }
  if (typeof raw.messageId !== "string" || !RUN_ID_PATTERN.test(raw.messageId)) return { ok: false, reason: "steer_identity_invalid" }
  return { ok: true, body: { message: raw.message, messageId: raw.messageId } }
}

// Match exact path shapes only. The resolver still checks the verb before
// validating the captured run id, and the upstream guards stay independent.
const companionResource = name => segments =>
  segments.length === 2 && segments[0] === "companion" && segments[1] === name ? {} : null
const runAction = (group, action) => segments =>
  segments.length === 4 && segments[0] === group && segments[1] === "runs" && segments[3] === action
    ? { runId: segments[2] } : null

const ROUTES = [
  {
    id: "companion-permissions", kind: "upstream", method: "GET",
    match: segments => segments.length === 2 && segments[0] === "companion" && segments[1] === "permissions" ? {} : null,
    auth: "device-signature",
    upstream: params => `/api/codevalanche-desktop/permissions?${params.query}`,
  },
  {
    // Owner, 11 Oct 2026: with nothing picked, the phone names the mode the
    // harness itself reports it starts in, from the desktop's own read. The
    // `part` comes from this PATH; the phone never sends one.
    id: "companion-permissions-harness-mode", kind: "upstream", method: "GET",
    match: segments => segments.length === 3 && segments[0] === "companion" && segments[1] === "permissions" && segments[2] === "harness-mode" ? {} : null,
    auth: "device-signature",
    upstream: params => `/api/codevalanche-desktop/permissions?${params.query}`,
  },
  {
    id: "companion-admission-receipt", kind: "upstream-write", method: "POST",
    match: segments => segments.length === 3 && segments[0] === "companion" && segments[1] === "admissions" && segments[2] === "receipt" ? {} : null,
    auth: "device-signature",
    body: raw => {
      if (!raw || typeof raw.admissionKey !== "string" || !RUN_ID_PATTERN.test(raw.admissionKey)
        || typeof raw.workspaceRoot !== "string" || !contracts.validateCompanionWorkspaceRoot(raw.workspaceRoot.trim())
        || !isCompanionPlainLocalWorkspaceRoot(raw.workspaceRoot.trim()) // Lot G — G3 (SEC-01)
        || (raw.conversationId !== null && (typeof raw.conversationId !== "string" || !OPAQUE_ID_PATTERN.test(raw.conversationId)))
        || !companionWorkspaceId(raw.workspaceId).ok) return { ok: false, reason: "admission_scope_invalid" }
      return { ok: true, body: { admissionKey: raw.admissionKey, workspaceRoot: raw.workspaceRoot, conversationId: raw.conversationId, ...(raw.workspaceId ? { workspaceId: raw.workspaceId } : {}) } }
    },
    upstream: () => "/api/codevalanche-desktop/agent/admissions/receipt",
  },
  {
    id: "companion-voice", kind: "upstream-write-large", method: "POST",
    match: (segments) => segments.length === 3 && segments[0] === "companion" && segments[1] === "voice" && segments[2] === "transcribe" ? {} : null,
    auth: "device-signature", body: buildCompanionVoiceBody,
    upstream: () => "/api/codevalanche-desktop/voice/transcribe",
  },
  {
    id: "companion-run-steer", kind: "upstream-write", method: "POST", maxBodyBytes: COMPANION_PROMPT_BODY_BYTES,
    match: runAction("companion", "steer"),
    auth: "device-signature", body: buildCompanionSteerBody,
    upstream: ({ runId }) => `/api/codevalanche-desktop/agent/runs/${encodeURIComponent(runId)}/steer`,
  },
  {
    id: "health",
    kind: "bridge",
    method: "GET",
    match: (segments) => (segments.length === 1 && segments[0] === "health" ? {} : null),
    auth: "none",
  },
  {
    id: "pair",
    kind: "bridge",
    method: "POST",
    match: (segments) => (segments.length === 1 && segments[0] === "pair" ? {} : null),
    auth: "pairing-code",
  },
  {
    id: "runs",
    kind: "upstream",
    method: "GET",
    match: (segments) => (segments.length === 2 && segments[0] === "mirror" && segments[1] === "runs" ? {} : null),
    auth: "device-signature",
   
    upstream: () => "/api/codevalanche-desktop/agent/runs",
  },
  {
    id: "run-events-detail",
    kind: "upstream",
    method: "GET",
    match: segments => segments.length === 5 && segments[0] === "mirror" && segments[1] === "runs" && segments[3] === "events" && segments[4] === "detail" ? { runId: segments[2] } : null,
    auth: "device-signature",
   
    upstream: ({ runId }) => `/api/codevalanche-desktop/agent/runs/${encodeURIComponent(runId)}/events/detail`,
  },
  {
    id: "run-events",
    kind: "upstream",
    method: "GET",
    match: runAction("mirror", "events"),
    auth: "device-signature",
   
    upstream: ({ runId }) => `/api/codevalanche-desktop/agent/runs/${encodeURIComponent(runId)}/events`,
  },
  {
    id: "run-stream",
    kind: "stream",
    method: "GET",
    match: runAction("mirror", "stream"),
    auth: "device-signature",
   
    // The stream is a bridge-side tail of the SAME read-only events endpoint.
    // It deliberately does NOT use Codevalanche's `/run/stream` route: that one
    // *starts* a run. A mirror observes; it must not be able to drive.
    upstream: ({ runId }) => `/api/codevalanche-desktop/agent/runs/${encodeURIComponent(runId)}/events`,
  },
  {
    // The bytes of one attachment a transcript names (a screenshot sent from
    // the phone or the desktop, a file the agent produced), relayed as-is with
    // its content type. The only binary read; bounded on the bridge.
    id: "attachment",
    kind: "upstream-binary",
    method: "GET",
    match: (segments) =>
      segments.length === 4 && segments[0] === "mirror" && segments[1] === "attachments"
        ? { workspaceId: segments[2], attachmentId: segments[3] }
        : null,
    auth: "device-signature",
   
    upstream: ({ workspaceId, attachmentId }) => `/api/codevalanche-desktop/agent/chat-attachments?workspaceId=${encodeURIComponent(workspaceId)}&attachmentId=${encodeURIComponent(attachmentId)}`,
  },
  {
    id: "companion-options",
    kind: "upstream",
    method: "GET",
    match: companionResource("options"),
    auth: "device-signature",
   
    // Registered workspaces + suggested defaults so the phone composer offers
    // only choices the desktop already owns.
    upstream: () => "/api/codevalanche-desktop/agent/companion",
  },
  {
    id: "companion-models",
    kind: "upstream",
    method: "GET",
    match: companionResource("models"),
    auth: "device-signature",
   
    // The same catalog the studio model picker reads.
    upstream: () => "/api/codevalanche-desktop/models",
  },
  {
    id: "companion-host-load",
    kind: "upstream",
    method: "GET",
    match: companionResource("host-load"),
    auth: "device-signature",
    // PC resources (18 Dec 2026): how loaded this computer is (HostLoadSnapshot v1).
    // Each read keeps the desktop measuring a few seconds more; no reads, no measuring.
    upstream: () => "/api/codevalanche-desktop/host-load",
  },
  {
    id: "companion-run-start",
    kind: "upstream-write",
    method: "POST",
    match: companionResource("runs"),
    auth: "device-signature",
   
    maxBodyBytes: COMPANION_PROMPT_BODY_BYTES, // #91: 80 000-character prompts, like the desktop
    body: buildCompanionRunStartBody,
    // The run START of the desktop-protocol sequence. The server drives the
    // native external_agent.run input and execution without a Codevalanche
    // permission or diff-apply layer.
    upstream: () => "/api/codevalanche-desktop/agent/runs",
  },
  {
    id: "companion-attachment",
    // Its own kind: this is the ONE route allowed a large body, so the size
    // exception is attached to the route rather than raised for every write.
    kind: "upstream-write-large",
    method: "POST",
    match: companionResource("attachments"),
    auth: "device-signature",
   
    body: buildCompanionAttachmentBody,
    upstream: () => "/api/codevalanche-desktop/agent/chat-attachments",
  },
  {
    id: "companion-run-cancel",
    kind: "upstream-write",
    method: "POST",
    match: runAction("companion", "cancel"),
    auth: "device-signature",
    // Stopping a run is part of driving it, not of deciding its diffs.
   
    body: buildCompanionRunCancelBody,
    upstream: ({ runId }) =>
      `/api/codevalanche-desktop/agent/runs/${encodeURIComponent(runId)}/cancel`,
  },
  {
    id: "companion-question",
    kind: "upstream-write",
    method: "POST",
    match: runAction("companion", "question"),
    auth: "device-signature",
   
    body: buildCompanionQuestionAnswerBody,
    upstream: ({ runId }) =>
      `/api/codevalanche-desktop/agent/runs/${encodeURIComponent(runId)}/question`,
  },
  {
    // F12: recovery re-attaches to the SAME interrupted run by its path id; a
    // choice carried by a new run is the desktop's to start, once. Driving the
    // run, like Stop, so the same `run` grant.
    id: "companion-run-recover", kind: "upstream-write", method: "POST",
    match: runAction("companion", "recover"),
    auth: "device-signature", body: buildCompanionRunRecoverBody,
    upstream: ({ runId }) => `/api/codevalanche-desktop/agent/runs/${encodeURIComponent(runId)}/recover`,
  },
  {
    // A provider-native approval, answered on the run that raised it. The
    // decision word lives in the PATH, and `match` refuses any word outside
    // the closed grant table — so an unknown decision is not a route at all,
    // rather than a route that has to defend itself.
    id: "companion-run-approval",
    kind: "upstream-write",
    method: "POST",
    match: (segments) =>
      segments.length === 5 &&
      segments[0] === "companion" &&
      segments[1] === "runs" &&
      segments[3] === "approvals" &&
      COMPANION_NATIVE_APPROVAL_GRANTS.has(segments[4])
        ? { runId: segments[2], decision: segments[4] }
        : null,
    auth: "device-signature",
    // Its own scope: a device granted "run" may start and stop work, but
    // deciding what the harness is allowed to DO is a separate grant.
   
    body: buildCompanionNativeApprovalBody,
    upstream: ({ runId }) =>
      `/api/codevalanche-desktop/agent/runs/${encodeURIComponent(runId)}/approve`,
  },
  // #91: the prompt queue, queued Steer and goals — the composer's own authorities.
  ...COMPANION_QUEUE_GOAL_ROUTES,
  // #118: conversation update/delete, live permission mode, archive list, slash commands.
  ...COMPANION_CONVERSATION_ROUTES,
]

/**
 * Resolve an inbound request to a route decision.
 *
 * Returns `{ok: true, route, params, upstreamPath}` or `{ok: false, status, reason}`.
 * Never throws, never returns a partially-trusted result.
 */
export function resolveRoute(method, rawPath) {
  let url
  try {
    // The path and its query must come from the same parse.
    url = new URL(rawPath, "http://bridge.invalid")
  } catch {
    return { ok: false, status: 400, reason: "path_unparseable" }
  }

  const segments = url.pathname.split("/").filter((segment) => segment.length > 0)
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return { ok: false, status: 400, reason: "path_traversal" }
  }

  for (const route of ROUTES) {
    const params = route.match(segments)
    if (!params) continue
    if (route.method !== String(method).toUpperCase()) {
      return { ok: false, status: 405, reason: "method_not_allowed" }
    }
    if (params.runId !== undefined && !RUN_ID_PATTERN.test(params.runId)) {
      return { ok: false, status: 400, reason: "run_id_invalid" }
    }
    if (params.workspaceId !== undefined && !WORKSPACE_ID_PATTERN.test(params.workspaceId)) {
      return { ok: false, status: 400, reason: "workspace_id_invalid" }
    }
    if (params.attachmentId !== undefined && !/^[A-Za-z0-9_.-]{1,160}$/.test(params.attachmentId)) {
      return { ok: false, status: 400, reason: "attachment_id_invalid" }
    }
    if (["run-events", "run-stream", "run-events-detail"].includes(route.id)) {
      const read = readRunEventsQuery(url.searchParams, route.id === "run-events-detail")
      if (!read.ok) return read
      if (read.paged) params.pageRead = read
    }
    if (route.id === "companion-permissions" || route.id === "companion-permissions-harness-mode") {
      const query = url.searchParams
      const harnessMode = route.id === "companion-permissions-harness-mode"
      // The harness-mode read takes exactly the four keys and the project's id (ui-1141, 9 Nov 2026: projects sharing a folder
      // read their own), each once: an inbound `part` or any extra key is refused, never dropped (owner, 11 Oct 2026).
      if (harnessMode && ![SCOPE_KEYS, SCOPE_KEYS.replace("Id,workspaceRoot", "Id,workspaceId,workspaceRoot")].includes([...query.keys()].sort().join(","))) {
        return { ok: false, status: 400, reason: "permission_scope_invalid" }
      }
      const workspaceRoot = query.get("workspaceRoot") || ""
      const modelId = query.get("modelId") || ""
      const harnessId = query.get("harnessId") || ""
      const connectionId = query.get("connectionId") || "", project = companionWorkspaceId(query.get("workspaceId") ?? undefined)
      if (!contracts.validateCompanionWorkspaceRoot(workspaceRoot.trim()) || !OPAQUE_ID_PATTERN.test(modelId) || !project.ok
        || !isCompanionPlainLocalWorkspaceRoot(workspaceRoot.trim()) // Lot G — G3 (SEC-01)
        || !NATIVE_PERMISSION_CONTRACT_IDS.has(harnessId) || !CONNECTION_ID_PATTERN.test(connectionId)) {
        return { ok: false, status: 400, reason: "permission_scope_invalid" }
      }
      params.query = new URLSearchParams({
        workspaceRoot, modelId, harnessId, connectionId, ...(project.id ? { workspaceId: project.id } : {}), ...(harnessMode ? { part: "harness-mode" } : {}),
      }).toString()
    }
    if (typeof route.query === "function") { // #91: a route rebuilds its own closed query
      const read = route.query(url.searchParams)
      if (!read.ok) return { ok: false, status: 400, reason: read.reason }
      params.query = read.query
    }
    return {
      ok: true,
      route,
      params,
      upstreamPath: route.upstream ? route.upstream(params) + (params.pageRead ? `?${params.pageRead.query}` : "") : null,
    }
  }

  return { ok: false, status: 404, reason: "route_not_found" }
}

/** Every route the bridge knows, for the operator banner and for tests. */
export function listRoutes() {
  return ROUTES.map(({ id, kind, method, auth }) => ({ id, kind, method, auth }))
}

/**
 * True when the bridge is allowed to issue this upstream READ. The server
 * calls this immediately before `fetch`, so the closed-set guarantee holds
 * even if a future route table entry is added carelessly.
 */
export function isUpstreamRequestAllowed(method, upstreamPath) {
  if (String(method).toUpperCase() !== "GET") return false
  if (typeof upstreamPath !== "string") return false
  if (upstreamPath === "/api/codevalanche-desktop/agent/companion") return true
  if (upstreamPath === "/api/codevalanche-desktop/models") return true
  if (upstreamPath === "/api/codevalanche-desktop/host-load") return true
  if (upstreamPath.startsWith("/api/codevalanche-desktop/permissions?")) {
    const query = new URL(upstreamPath, "http://bridge.invalid").searchParams
    const keys = [...query.keys()].join(",").replace("connectionId,workspaceId", "connectionId") // a project's id, once (ui-1141)
    // The catalogue, or the harness's own mode for the same scope; nothing else.
    return (keys === "workspaceRoot,modelId,harnessId,connectionId"
      || (keys === "workspaceRoot,modelId,harnessId,connectionId,part" && query.get("part") === "harness-mode"))
      && Boolean(query.get("workspaceRoot")) && OPAQUE_ID_PATTERN.test(query.get("modelId") || "") && companionWorkspaceId(query.get("workspaceId") ?? undefined).ok
      && isCompanionPlainLocalWorkspaceRoot((query.get("workspaceRoot") || "").trim()) // Lot G — G3 (SEC-01)
      && NATIVE_PERMISSION_CONTRACT_IDS.has(query.get("harnessId")) && CONNECTION_ID_PATTERN.test(query.get("connectionId") || "")
  }
  // One attachment's bytes, by the two ids the route validated; nothing else
  // under chat-attachments (the store index, a path) is reachable.
  if (/^\/api\/codevalanche-desktop\/agent\/chat-attachments\?workspaceId=[A-Za-z0-9_.-]{1,128}&attachmentId=[A-Za-z0-9_.-]{1,160}$/.test(upstreamPath)) return true
  if (/\/events(?:\/detail)?(?:\?|$)/.test(upstreamPath)) return isRunEventsUpstreamAllowed(upstreamPath)
  if (isQueueGoalUpstreamReadAllowed(upstreamPath)) return true // #91: queue + goals snapshots
  if (isConversationControlUpstreamReadAllowed(upstreamPath)) return true // #118: archive list + slash commands
  return upstreamPath === "/api/codevalanche-desktop/agent/runs"
}

/**
 * True when the bridge is allowed to issue this upstream WRITE. Deliberately a
 * separate guard from the read one: deleting either cannot silently widen the
 * other, and the write set contains only native run lifecycle operations.
 */
export function isUpstreamWriteAllowed(method, upstreamPath) {
  // #118: its own exact verbs (PATCH/DELETE on one conversation; POST elsewhere).
  if (isConversationControlUpstreamWriteAllowed(method, upstreamPath)) return true
  if (String(method).toUpperCase() !== "POST") return false
  if (typeof upstreamPath !== "string") return false
  if (upstreamPath === "/api/codevalanche-desktop/agent/runs") return true
  if (upstreamPath === "/api/codevalanche-desktop/agent/admissions/receipt") return true
  if (upstreamPath === "/api/codevalanche-desktop/agent/chat-attachments") return true
  if (upstreamPath === "/api/codevalanche-desktop/voice/transcribe") return true
  if (isQueueGoalUpstreamWriteAllowed(upstreamPath)) return true // #91: queue, queued Steer, goals
  return /^\/api\/codevalanche-desktop\/agent\/runs\/[A-Za-z0-9_-]{1,128}\/(?:cancel|question|approve|steer|recover)$/.test(upstreamPath)
}

/**
 * Private writes for the desktop-protocol run-start sequence only
 * (external_agent.run input → run). No inbound path maps to input/run; the
 * bridge constructs both bodies from the validated companion request.
 */
export function isCompanionRunOrchestrationWriteAllowed(method, upstreamPath) {
  if (String(method).toUpperCase() !== "POST" || typeof upstreamPath !== "string") return false
  return /^\/api\/codevalanche-desktop\/agent\/runs\/[A-Za-z0-9_-]{1,128}\/(?:input|run)$/.test(upstreamPath)
}
