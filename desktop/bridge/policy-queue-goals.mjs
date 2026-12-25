/**
 * #91 (owner, 11 Oct 2026): the phone's prompt queue, queued Steer and goals.
 *
 * NO PARALLEL PATH. Every route here relays to the SAME authority the desktop
 * composer calls — the server-owned prompt queue
 * (`/api/codevalanche/workspaces/{id}/prompt-queue`), the queued-Steer
 * operation (`/api/codevalanche-desktop/agent/queued-steer`) and the
 * conversation goals (`.../conversations/{id}/goals`) — under the same
 * local-owner session the bridge already presents. Those authorities keep their
 * own strict schemas, CAS generations, idempotency and bounds; nothing is
 * decided here that they do not decide again.
 *
 * WHAT THE BRIDGE ADDS is the same as for every other companion route: device
 * signature, single-use write signatures, the audit chain (server.mjs), and bodies
 * REBUILT from whitelisted fields — never a passthrough. The prompt queue's
 * dispatcher intents (claim, start_claim, complete_claim, …) are the desktop
 * host's own and have no spelling a phone can send.
 *
 * Split out of policy.mjs to keep that file under its line ceiling; policy.mjs
 * spreads these routes into its closed table and asks the two guards below
 * from its own closed allowlists.
 */
import * as contracts from "./generated/companionValidators.js"

/**
 * A prompt-carrying body (run start, Steer, queued prompt): 80 000 UTF-16
 * units (`CODEVALANCHE_WORKSPACE_MODEL_PROMPT_TEXT_MAX_CHARS`) can need up to
 * six bytes each once JSON-escaped, plus the surrounding fields.
 */
export const COMPANION_PROMPT_BODY_BYTES = 512 * 1024

/**
 * #117: a queued prompt carries TWO texts of up to 80 000 characters each
 * (`body` and `displayBody`), so its intent gets twice the prompt budget plus
 * the 128 KiB the rest of the payload always had.
 */
export const COMPANION_QUEUE_INTENT_BODY_BYTES = 2 * COMPANION_PROMPT_BODY_BYTES + 128 * 1024

const WORKSPACE_ID = /^[A-Za-z0-9_.-]{1,128}$/u
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,96}$/u
const QUEUE_GENERATION = /^pqg_[a-f0-9-]{1,92}$/u
const QUEUE_ROW_ID = /^pqr_[A-Za-z0-9_-]{1,92}$/u
const OPAQUE_KEY = /^[A-Za-z0-9:_.-]{1,200}$/u
const GOAL_ID = /^goal_[A-Za-z0-9-]{1,115}$/u
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/u
/**
 * The desktop authority's own byte bound (`WORKSPACE_PROMPT_QUEUE_MAX_PAYLOAD_BYTES`):
 * both texts at six JSON bytes per character, plus 128 KiB for every other
 * field, so the 80 000-character rule always binds first.
 */
const QUEUE_PAYLOAD_MAX_BYTES = 131_072 + 2 * 6 * 80_000
const GOAL_OBJECTIVE_MAX = 4000

const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const isText = (value, max) => typeof value === "string" && value.length >= 1 && value.length <= max
const isCount = (value, min = 0) => Number.isSafeInteger(value) && value >= min
const refuse = (reason) => ({ ok: false, reason })

/** The user intents the desktop composer sends. Dispatcher intents are absent by design. */
const USER_QUEUE_INTENTS = new Set(["enqueue", "edit", "remove", "move", "promote", "retry", "clear", "pause", "resume"])

/**
 * The queued prompt's own fields, top level only. The prompt queue's strict
 * schema validates each one (and refuses anything unknown) exactly as it does
 * for the composer; `skills` (ignored upstream) and the retired orchestration
 * request are deliberately not forwarded.
 */
const QUEUE_PAYLOAD_FIELDS = [
  "queuePayloadVersion", "nativePermission", "id", "conversationId", "body", "references", "displayBody",
  "createdAt", "workspaceRevision", "attachments", "modelId", "modelChoice", "reasoningEffort", "nativeParameter",
  "executionContext", "nativeParameterBindingKey", "mode", "attachmentBatchId", "replaceRunId",
]

function rebuildQueuePayload(raw) {
  if (!isObject(raw)) return null
  // #117: the same character rule as a run start and a Steer (generated from the schema).
  if (!contracts.validateCompanionPromptQueuePayloadBody(raw.body)
    || (raw.displayBody !== undefined && !contracts.validateCompanionPromptQueuePayloadDisplayBody(raw.displayBody))) return null
  const payload = {}
  for (const field of QUEUE_PAYLOAD_FIELDS) if (raw[field] !== undefined) payload[field] = raw[field]
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > QUEUE_PAYLOAD_MAX_BYTES) return null
  return payload
}

export function buildCompanionPromptQueueIntentBody(raw) {
  if (!isObject(raw) || !USER_QUEUE_INTENTS.has(raw.kind)) return refuse("queue_intent_invalid")
  if (typeof raw.conversationId !== "string" || !CONVERSATION_ID.test(raw.conversationId)
    || typeof raw.expectedGeneration !== "string" || !QUEUE_GENERATION.test(raw.expectedGeneration)
    || !isCount(raw.expectedSequence)
    || typeof raw.idempotencyKey !== "string" || !OPAQUE_KEY.test(raw.idempotencyKey)) return refuse("queue_intent_identity_invalid")
  const body = {
    kind: raw.kind,
    conversationId: raw.conversationId,
    expectedGeneration: raw.expectedGeneration,
    expectedSequence: raw.expectedSequence,
    idempotencyKey: raw.idempotencyKey,
  }
  const needsRow = !["enqueue", "clear", "pause", "resume"].includes(raw.kind)
  if (needsRow) {
    if (typeof raw.rowId !== "string" || !QUEUE_ROW_ID.test(raw.rowId)) return refuse("queue_row_id_invalid")
    body.rowId = raw.rowId
  }
  if (raw.kind === "enqueue") {
    if (raw.priority !== "back" && raw.priority !== "front") return refuse("queue_priority_invalid")
    body.priority = raw.priority
  }
  if (raw.kind === "edit") {
    if (!isCount(raw.expectedRowRevision, 1)) return refuse("queue_row_revision_invalid")
    body.expectedRowRevision = raw.expectedRowRevision
  }
  if (raw.kind === "enqueue" || raw.kind === "edit") {
    const payload = rebuildQueuePayload(raw.payload)
    if (!payload) return refuse("queue_payload_invalid")
    body.payload = payload
  }
  if (raw.kind === "move") {
    if (!isCount(raw.targetIndex)) return refuse("queue_target_index_invalid")
    body.targetIndex = raw.targetIndex
  }
  return { ok: true, body }
}

const QUEUED_STEER_ACTIONS = new Set(["steer", "reconcile", "resend", "discard"])

export function buildCompanionQueuedSteerBody(raw, params) {
  if (!isObject(raw) || !QUEUED_STEER_ACTIONS.has(raw.action)) return refuse("queued_steer_action_invalid")
  const needsDelivery = raw.action === "steer"
  const needsRun = needsDelivery || raw.action === "resend"
  if (typeof raw.conversationId !== "string" || !CONVERSATION_ID.test(raw.conversationId)
    || typeof raw.rowId !== "string" || !QUEUE_ROW_ID.test(raw.rowId)) return refuse("queued_steer_identity_invalid")
  const body = { action: raw.action, workspaceId: params.workspaceId, conversationId: raw.conversationId, rowId: raw.rowId }
  for (const field of ["runId", "promptId", "deliveryId"]) {
    const required = field === "runId" ? needsRun : needsDelivery
    if (raw[field] === undefined && !required) continue
    if (typeof raw[field] !== "string" || !/^[A-Za-z0-9_.-]{1,200}$/u.test(raw[field])) return refuse("queued_steer_identity_invalid")
    body[field] = raw[field]
  }
  return { ok: true, body }
}

const GOAL_CONTROL_ACTIONS = new Set(["pause_goal", "resume_goal", "stop_goal"])

export function buildCompanionGoalActionBody(raw) {
  if (!isObject(raw) || typeof raw.action !== "string") return refuse("goal_action_invalid")
  const optionalRunId = () => raw.runId === undefined || (typeof raw.runId === "string" && contracts.validateCompanionRunId(raw.runId))
  switch (raw.action) {
    case "set_goal":
      if (!isText(raw.objective, GOAL_OBJECTIVE_MAX) || !raw.objective.trim()) return refuse("goal_objective_invalid")
      if (raw.goalId !== undefined || raw.expectedControlRevision !== undefined) {
        if (typeof raw.goalId !== "string" || !GOAL_ID.test(raw.goalId) || !isCount(raw.expectedControlRevision)) {
          return refuse("goal_action_invalid")
        }
        return { ok: true, body: { action: "set_goal", objective: raw.objective,
          goalId: raw.goalId, expectedControlRevision: raw.expectedControlRevision } }
      }
      return { ok: true, body: { action: "set_goal", objective: raw.objective } }
    case "attach_run":
      if (typeof raw.runId !== "string" || !contracts.validateCompanionRunId(raw.runId)
        || (raw.goalId !== undefined && (typeof raw.goalId !== "string" || !GOAL_ID.test(raw.goalId)))) return refuse("goal_action_invalid")
      return { ok: true, body: { action: "attach_run", runId: raw.runId, ...(raw.goalId ? { goalId: raw.goalId } : {}) } }
    case "refresh_evidence":
      if (!optionalRunId()) return refuse("goal_action_invalid")
      return { ok: true, body: { action: "refresh_evidence", ...(raw.runId ? { runId: raw.runId } : {}) } }
    case "complete_goal":
      if (typeof raw.goalId !== "string" || !GOAL_ID.test(raw.goalId)
        || typeof raw.expectedUpdatedAt !== "string" || !ISO_INSTANT.test(raw.expectedUpdatedAt)
        || raw.objectiveAchieved !== true || raw.noRequiredWorkRemaining !== true || raw.evidenceReviewed !== true
        || !isText(raw.summary, 1000)) return refuse("goal_action_invalid")
      return {
        ok: true,
        body: {
          action: "complete_goal", goalId: raw.goalId, expectedUpdatedAt: raw.expectedUpdatedAt,
          objectiveAchieved: true, noRequiredWorkRemaining: true, evidenceReviewed: true, summary: raw.summary,
        },
      }
    default:
      if (!GOAL_CONTROL_ACTIONS.has(raw.action)
        || typeof raw.goalId !== "string" || !GOAL_ID.test(raw.goalId)
        || !isCount(raw.expectedControlRevision)
        || typeof raw.intentId !== "string" || !OPAQUE_KEY.test(raw.intentId) || raw.intentId.length > 120
        || (raw.reason !== undefined && (typeof raw.reason !== "string" || raw.reason.length > 1000))
        || !optionalRunId()) return refuse("goal_action_invalid")
      return {
        ok: true,
        body: {
          action: raw.action, goalId: raw.goalId, expectedControlRevision: raw.expectedControlRevision, intentId: raw.intentId,
          ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
          ...(raw.runId !== undefined ? { runId: raw.runId } : {}),
        },
      }
  }
}

/**
 * A run start's goal binding, in exactly the shape the desktop composer sends
 * (`agentChatDesktopProtocolRunLifecycle.ts`). It names the conversation the
 * run joins, so a goal without a conversation is refused.
 */
export function buildCompanionRunGoalBinding(raw, conversationId) {
  if (!isObject(raw) || typeof raw.id !== "string" || !GOAL_ID.test(raw.id)
    || !isText(raw.objective, GOAL_OBJECTIVE_MAX) || !raw.objective.trim()) return refuse("goal_invalid")
  if (typeof conversationId !== "string" || !CONVERSATION_ID.test(conversationId)) return refuse("goal_conversation_required")
  return {
    ok: true,
    goal: { id: raw.id, objective: raw.objective, conversationId, statusAtStart: "active", evidencePolicyVersion: 1 },
  }
}

const workspacePath = (workspaceId) => `/api/codevalanche/workspaces/${encodeURIComponent(workspaceId)}`
const matchWorkspace = (segments, length, tail) =>
  segments.length === length && segments[0] === "companion" && segments[1] === "workspaces"
    && WORKSPACE_ID.test(segments[2]) && tail.every((word, index) => word === null || segments[3 + index] === word)
const matchConversation = (segments, tail) =>
  matchWorkspace(segments, 5 + tail.length, ["conversations", null, ...tail]) && CONVERSATION_ID.test(segments[4])
    ? { workspaceId: segments[2], conversationId: segments[4] }
    : null

/** Routes for policy.mjs's closed table (same shape as its own entries). */
export const COMPANION_QUEUE_GOAL_ROUTES = Object.freeze([
  {
    id: "companion-prompt-queue", kind: "upstream", method: "GET",
    match: (segments) => matchWorkspace(segments, 4, ["prompt-queue"]) ? { workspaceId: segments[2] } : null,
    query: (search) => {
      const conversationId = search.get("conversationId") || ""
      const observedGeneration = search.get("observedGeneration")
      if (!CONVERSATION_ID.test(conversationId)
        || (observedGeneration !== null && !QUEUE_GENERATION.test(observedGeneration))) return refuse("queue_query_invalid")
      return { ok: true, query: new URLSearchParams({ conversationId, ...(observedGeneration ? { observedGeneration } : {}) }).toString() }
    },
    auth: "device-signature",
    upstream: ({ workspaceId, query }) => `${workspacePath(workspaceId)}/prompt-queue?${query}`,
  },
  {
    id: "companion-prompt-queue-intent", kind: "upstream-write", method: "POST", maxBodyBytes: COMPANION_QUEUE_INTENT_BODY_BYTES,
    match: (segments) => matchWorkspace(segments, 5, ["prompt-queue", "intents"]) ? { workspaceId: segments[2] } : null,
    auth: "device-signature", body: buildCompanionPromptQueueIntentBody,
    upstream: ({ workspaceId }) => `${workspacePath(workspaceId)}/prompt-queue`,
  },
  {
    id: "companion-queued-steer", kind: "upstream-write", method: "POST",
    match: (segments) => matchWorkspace(segments, 4, ["queued-steer"]) ? { workspaceId: segments[2] } : null,
    auth: "device-signature", body: buildCompanionQueuedSteerBody,
    upstream: () => "/api/codevalanche-desktop/agent/queued-steer",
  },
  {
    id: "companion-goals", kind: "upstream", method: "GET",
    match: (segments) => matchConversation(segments, ["goals"]),
    auth: "device-signature",
    upstream: ({ workspaceId, conversationId }) => `${workspacePath(workspaceId)}/conversations/${conversationId}/goals`,
  },
  {
    id: "companion-goal-action", kind: "upstream-write", method: "POST",
    match: (segments) => matchConversation(segments, ["goals", "actions"]),
    auth: "device-signature", body: buildCompanionGoalActionBody,
    upstream: ({ workspaceId, conversationId }) => `${workspacePath(workspaceId)}/conversations/${conversationId}/goals`,
  },
])

const UPSTREAM_WORKSPACE = String.raw`^/api/codevalanche/workspaces/[A-Za-z0-9_.-]{1,128}`
const QUEUE_READ = new RegExp(`${UPSTREAM_WORKSPACE}/prompt-queue\\?conversationId=[A-Za-z0-9_-]{1,96}(?:&observedGeneration=pqg_[a-f0-9-]{1,92})?$`, "u")
const QUEUE_WRITE = new RegExp(`${UPSTREAM_WORKSPACE}/prompt-queue$`, "u")
const GOALS = new RegExp(`${UPSTREAM_WORKSPACE}/conversations/[A-Za-z0-9_-]{1,96}/goals$`, "u")

/** Closed upstream READ set for these routes (policy.mjs `isUpstreamRequestAllowed`). */
export function isQueueGoalUpstreamReadAllowed(upstreamPath) {
  return typeof upstreamPath === "string" && (QUEUE_READ.test(upstreamPath) || GOALS.test(upstreamPath))
}

/**
 * Closed upstream WRITE set for these routes (policy.mjs
 * `isUpstreamWriteAllowed`). These are bounded authority calls whose answer
 * the phone needs (snapshot, generation, goal), so server.mjs keeps them
 * attached rather than detaching them like a run.
 */
export function isQueueGoalUpstreamWriteAllowed(upstreamPath) {
  return typeof upstreamPath === "string" && (QUEUE_WRITE.test(upstreamPath) || GOALS.test(upstreamPath)
    || upstreamPath === "/api/codevalanche-desktop/agent/queued-steer")
}
