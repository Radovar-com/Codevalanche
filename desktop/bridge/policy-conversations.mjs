/**
 * #118 (owner, 11 Oct 2026): "an experience identical to Claude's or ChatGPT's"
 * — the phone manages its conversations, the running turn's permission mode
 * and the harness's slash commands the way the desktop does.
 *
 * NO PARALLEL PATH. Every route here relays to the endpoint the Studio desktop
 * itself calls for the same act, under the local-owner session the bridge
 * already presents:
 *
 *   update  (rename, pin, archive or restore, mark read, the model, effort and
 *            permission chosen IN the conversation)
 *                    → PATCH  /api/codevalanche/workspaces/{id}/conversations/{id}
 *   delete  (the desktop's own Delete: soft, restorable)
 *                    → DELETE /api/codevalanche/workspaces/{id}/conversations/{id}
 *   permission mode picked while a run works
 *                    → POST   /api/codevalanche-desktop/agent/runs/{id}/permission-mode
 *   archived conversations (the App Archive list)
 *                    → GET    /api/codevalanche-desktop/archive/conversations
 *   slash-command catalog and a prompt command's expansion
 *                    → GET/POST /api/codevalanche-desktop/harness-commands
 *
 * Those authorities keep their own schemas, fences and refusals; nothing is
 * decided here that they do not decide again. A permanent delete has no
 * spelling a phone can send, and the archive sweep's own fields
 * (`auto_inactive`, inactive days, projectless origin, the `updatedAt` fence)
 * never travel.
 *
 * Inbound, every write is a POST like every other companion write (the closed
 * table's invariant); `upstreamMethod` names the one verb the desktop route
 * takes, and the upstream guard below admits PATCH and DELETE on exactly one
 * conversation path and nowhere else. WHAT THE BRIDGE ADDS is unchanged:
 * device signature, single-use write signatures, the audit chain (server.mjs), and bodies rebuilt from
 * whitelisted, validated fields.
 *
 * Split out of policy.mjs to keep that file under its line ceiling; policy.mjs
 * spreads these routes into its closed table and asks the guards below from
 * its own closed allowlists.
 */
import * as contracts from "./generated/companionValidators.js"

const WORKSPACE_ID = /^[A-Za-z0-9_.-]{1,128}$/u
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,96}$/u
const isObject = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value)
const refuse = (reason) => ({ ok: false, reason })

/** The desktop prompt-expansion route's own request bound (`harness-commands/route.ts`). */
const HARNESS_EXPAND_MAX_BYTES = 65_536

/**
 * Serialize a validated native permission selection into the envelope the
 * desktop's native adapters expect. The selected id stays opaque: the harness
 * still checks it against its live catalogue, and no approval or sandbox
 * policy is derived from its text. Shared by the run start (policy.mjs).
 */
export function companionNativePermissionEnvelope({ contractId, value }) {
  if (contractId === "zcode") return { contractId, value, native: { mode: value } }
  if (contractId === "gemini-cli") return { contractId, value, native: { approvalMode: value } }
  if (contractId === "codex") return { contractId, value, native: { permissions: value } }
  if (contractId === "claude-code") return { contractId, value, native: { permissionMode: value } }
  return { contractId, value }
}

/** The fields the desktop's conversation PATCH takes from a person, in its own order. */
const CONVERSATION_UPDATE_FIELDS = ["title", "pinned", "archived", "modelId", "reasoningEffort", "permissionMode", "read"]
const CONVERSATION_UPDATE_VALIDATORS = {
  title: contracts.validateCompanionConversationUpdateRequestTitle,
  pinned: contracts.validateCompanionConversationUpdateRequestPinned,
  archived: contracts.validateCompanionConversationUpdateRequestArchived,
  modelId: contracts.validateCompanionConversationUpdateRequestModelId,
  reasoningEffort: contracts.validateCompanionConversationUpdateRequestReasoningEffort,
  permissionMode: contracts.validateCompanionConversationUpdateRequestPermissionMode,
  read: contracts.validateCompanionConversationUpdateRequestRead,
}

export function buildCompanionConversationUpdateBody(raw) {
  if (!isObject(raw)) return refuse("conversation_update_invalid")
  const body = {}
  for (const field of CONVERSATION_UPDATE_FIELDS) {
    if (raw[field] === undefined) continue
    if (!CONVERSATION_UPDATE_VALIDATORS[field](raw[field])) return refuse("conversation_update_invalid")
    body[field] = raw[field]
  }
  if (Object.keys(body).length === 0) return refuse("conversation_update_empty")
  return { ok: true, body }
}

/** The desktop's Delete takes no body: nothing the phone sends travels. */
export function buildCompanionConversationDeleteBody(raw) {
  if (raw !== undefined && !isObject(raw)) return refuse("conversation_delete_invalid")
  return { ok: true, body: null }
}

export function buildCompanionRunPermissionModeBody(raw) {
  if (!isObject(raw) || !contracts.validateCompanionRunPermissionModeRequestPermission(raw.permission)) return refuse("native_permission_invalid")
  const { contractId, value } = raw.permission
  return { ok: true, body: { permission: companionNativePermissionEnvelope({ contractId, value }) } }
}

/** Harness, connection and project the command catalog belongs to, in the composer's own order. */
const HARNESS_BINDING_REQUIRED = ["workspaceRoot", "driverId", "harnessId", "connectionId"]
const HARNESS_BINDING_OPTIONAL = ["modelConnectionId", "nativeAccountRef", "harnessVersion"]
const HARNESS_BINDING_VALIDATORS = {
  workspaceRoot: contracts.validateCompanionHarnessCommandsQueryWorkspaceRoot,
  driverId: contracts.validateCompanionHarnessCommandsQueryDriverId,
  harnessId: contracts.validateCompanionHarnessCommandsQueryHarnessId,
  connectionId: contracts.validateCompanionHarnessCommandsQueryConnectionId,
  modelConnectionId: contracts.validateCompanionHarnessCommandsQueryModelConnectionId,
  nativeAccountRef: contracts.validateCompanionHarnessCommandsQueryNativeAccountRef,
  harnessVersion: contracts.validateCompanionHarnessCommandsQueryHarnessVersion,
}

/** Read the binding from `read(name)`; `null` when any present value is malformed or a required one is absent. */
function readHarnessBinding(read) {
  const binding = {}
  for (const field of [...HARNESS_BINDING_REQUIRED, ...HARNESS_BINDING_OPTIONAL]) {
    const value = read(field)
    if (value === undefined || value === null) {
      if (HARNESS_BINDING_REQUIRED.includes(field)) return null
      continue
    }
    if (typeof value !== "string" || !HARNESS_BINDING_VALIDATORS[field](value)) return null
    binding[field] = value
  }
  return binding
}

export function readCompanionHarnessCommandsQuery(search) {
  const binding = readHarnessBinding((field) => search.get(field))
  if (!binding) return refuse("harness_commands_query_invalid")
  return { ok: true, query: new URLSearchParams(binding).toString() }
}

export function buildCompanionHarnessCommandExpandBody(raw) {
  if (!isObject(raw)) return refuse("harness_command_expand_invalid")
  const binding = readHarnessBinding((field) => raw[field])
  if (!binding
    || !contracts.validateCompanionHarnessCommandExpandRequestCommand(raw.command)
    || !contracts.validateCompanionHarnessCommandExpandRequestSourceId(raw.sourceId)
    || !contracts.validateCompanionHarnessCommandExpandRequestArguments(raw.arguments)) return refuse("harness_command_expand_invalid")
  const body = { ...binding, command: raw.command, sourceId: raw.sourceId, arguments: raw.arguments }
  if (Buffer.byteLength(JSON.stringify(body), "utf8") > HARNESS_EXPAND_MAX_BYTES) return refuse("harness_command_expand_too_large")
  return { ok: true, body }
}

export function readCompanionArchivedConversationsQuery(search) {
  const query = new URLSearchParams()
  const limit = search.get("limit")
  if (limit !== null) {
    if (!/^[1-9]\d{0,2}$/u.test(limit) || !contracts.validateCompanionArchivedConversationsQueryLimit(Number(limit))) return refuse("archive_query_invalid")
    query.set("limit", limit)
  }
  const cursor = search.get("cursor")
  if (cursor !== null) {
    if (!contracts.validateCompanionArchivedConversationsQueryCursor(cursor)) return refuse("archive_query_invalid")
    query.set("cursor", cursor)
  }
  return { ok: true, query: query.toString() }
}

const conversationPath = ({ workspaceId, conversationId }) =>
  `/api/codevalanche/workspaces/${encodeURIComponent(workspaceId)}/conversations/${encodeURIComponent(conversationId)}`
const matchConversationControl = (segments, verb) =>
  segments.length === 6 && segments[0] === "companion" && segments[1] === "workspaces" && WORKSPACE_ID.test(segments[2])
    && segments[3] === "conversations" && CONVERSATION_ID.test(segments[4]) && segments[5] === verb
    ? { workspaceId: segments[2], conversationId: segments[4] }
    : null
const matchExact = (segments, words) => segments.length === words.length && words.every((word, index) => segments[index] === word)

/** Routes for policy.mjs's closed table (same shape as its own entries). */
export const COMPANION_CONVERSATION_ROUTES = Object.freeze([
  {
    id: "companion-conversation-update", kind: "upstream-write", method: "POST", upstreamMethod: "PATCH",
    match: (segments) => matchConversationControl(segments, "update"),
    auth: "device-signature", body: buildCompanionConversationUpdateBody,
    upstream: conversationPath,
  },
  {
    id: "companion-conversation-delete", kind: "upstream-write", method: "POST", upstreamMethod: "DELETE",
    match: (segments) => matchConversationControl(segments, "delete"),
    auth: "device-signature", body: buildCompanionConversationDeleteBody,
    upstream: conversationPath,
  },
  {
    id: "companion-run-permission-mode", kind: "upstream-write", method: "POST",
    match: (segments) => segments.length === 4 && segments[0] === "companion" && segments[1] === "runs" && segments[3] === "permission-mode"
      ? { runId: segments[2] }
      : null,
    auth: "device-signature", body: buildCompanionRunPermissionModeBody,
    upstream: ({ runId }) => `/api/codevalanche-desktop/agent/runs/${encodeURIComponent(runId)}/permission-mode`,
  },
  {
    id: "companion-archived-conversations", kind: "upstream", method: "GET",
    match: (segments) => matchExact(segments, ["companion", "archive", "conversations"]) ? {} : null,
    query: readCompanionArchivedConversationsQuery,
    auth: "device-signature",
    upstream: ({ query }) => `/api/codevalanche-desktop/archive/conversations${query ? `?${query}` : ""}`,
  },
  {
    id: "companion-harness-commands", kind: "upstream", method: "GET",
    match: (segments) => matchExact(segments, ["companion", "harness-commands"]) ? {} : null,
    query: readCompanionHarnessCommandsQuery,
    auth: "device-signature",
    upstream: ({ query }) => `/api/codevalanche-desktop/harness-commands?${query}`,
  },
  {
    id: "companion-harness-command-expand", kind: "upstream-write", method: "POST",
    match: (segments) => matchExact(segments, ["companion", "harness-commands", "expand"]) ? {} : null,
    auth: "device-signature", body: buildCompanionHarnessCommandExpandBody,
    upstream: () => "/api/codevalanche-desktop/harness-commands",
  },
])

const CONVERSATION_UPSTREAM = /^\/api\/codevalanche\/workspaces\/([A-Za-z0-9_.-]{1,128})\/conversations\/[A-Za-z0-9_-]{1,96}$/u
const PERMISSION_MODE_UPSTREAM = /^\/api\/codevalanche-desktop\/agent\/runs\/[A-Za-z0-9_-]{1,128}\/permission-mode$/u
const ARCHIVE_UPSTREAM = "/api/codevalanche-desktop/archive/conversations"
const HARNESS_COMMANDS_UPSTREAM = "/api/codevalanche-desktop/harness-commands"

/**
 * The upstream WRITE guard for these routes: PATCH or DELETE on exactly one
 * conversation, POST to a run's permission mode or to the command expansion.
 * Every other verb and path — a permanent delete, a sibling route, a
 * traversal — is refused.
 */
export function isConversationControlUpstreamWriteAllowed(method, upstreamPath) {
  if (typeof upstreamPath !== "string") return false
  const verb = String(method).toUpperCase()
  const conversation = CONVERSATION_UPSTREAM.exec(upstreamPath)
  if (conversation) return (verb === "PATCH" || verb === "DELETE") && conversation[1] !== "." && conversation[1] !== ".."
  return verb === "POST" && (upstreamPath === HARNESS_COMMANDS_UPSTREAM || PERMISSION_MODE_UPSTREAM.test(upstreamPath))
}

/** A query whose keys are exactly the present names of `order`, once each and in that order. */
function hasClosedQuery(search, order) {
  const keys = [...search.keys()]
  const expected = order.filter((name) => search.has(name))
  return keys.length === expected.length && keys.every((key, index) => key === expected[index])
}

/** The upstream READ guard for these routes: the archive list and the command catalog, closed queries only. */
export function isConversationControlUpstreamReadAllowed(upstreamPath) {
  if (typeof upstreamPath !== "string") return false
  if (upstreamPath === ARCHIVE_UPSTREAM) return true
  if (upstreamPath.startsWith(`${ARCHIVE_UPSTREAM}?`)) {
    const search = new URLSearchParams(upstreamPath.slice(ARCHIVE_UPSTREAM.length + 1))
    return hasClosedQuery(search, ["limit", "cursor"]) && readCompanionArchivedConversationsQuery(search).ok
  }
  if (upstreamPath.startsWith(`${HARNESS_COMMANDS_UPSTREAM}?`)) {
    const search = new URLSearchParams(upstreamPath.slice(HARNESS_COMMANDS_UPSTREAM.length + 1))
    return hasClosedQuery(search, [...HARNESS_BINDING_REQUIRED, ...HARNESS_BINDING_OPTIONAL]) && readCompanionHarnessCommandsQuery(search).ok
  }
  return false
}
