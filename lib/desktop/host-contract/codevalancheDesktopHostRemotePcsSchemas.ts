/**
 * Calculatoare (several PCs, parts 4 and 5, 18 Dec 2026): the fourteen
 * `remotePcs.*` commands, characterized from their adapter in (desktop/src-tauri/src/commands).
 * Both sides read the same corpus, remote-pcs-result-parity.json in the shell's tests.
 *
 * A row carries the other PC's handle (16 lower hex, never shown), a display
 * name, one of nine states and the few numbers the state needs. Secrets,
 * device ids, endpoints and error codes from the other PC never fit.
 */


/** The load chip's numbers, from the other PC's HostLoadSnapshot. */
export type CodevalancheRemotePcLoad = {
  readonly overall: "none" | "elevated" | "severe"
  readonly cpuPercent: number
  readonly memoryAvailableBytes: number
  readonly memoryTotalBytes: number
  /** This PC's clock when the snapshot arrived (never the other PC's). */
  readonly receivedAt: number
  /** The heaviest run's display name, when the other PC named one. */
  readonly heaviest?: string
}

type RowBase = Readonly<Record<"id" | "name", string>>

export type CodevalancheRemotePcRow =
  | (RowBase & { readonly state: "waitingForApproval"; readonly matchNumber?: string })
  | (RowBase & { readonly state: "connected"; readonly route: "home" | "internet"; readonly load?: CodevalancheRemotePcLoad })
  | (RowBase & { readonly state: "reconnecting"; readonly lostAt: number; readonly load?: CodevalancheRemotePcLoad })
  | (RowBase & { readonly state: "offline"; readonly lastSeenAt: number | null; readonly load?: CodevalancheRemotePcLoad })
  | (RowBase & { readonly state: "removed" | "notApproved" | "updateHost" | "clockSkew" | "turnedOffOnHost" })


type CodevalancheRemotePcMessage = { readonly id: string; readonly role: "user" | "assistant"; readonly body: string }
export type CodevalancheRemotePcConversation = {
  readonly id: string
  readonly workspaceId: string
  readonly title: string
  readonly updatedAt?: string
  readonly messages: readonly CodevalancheRemotePcMessage[]
}
export type CodevalancheRemotePcProject = RowBase

const CODEVALANCHE_REMOTE_PCS_COMMON_ERRORS = ["unauthorized_sender", "feature_disabled", "host_authority_unavailable"] as const
const CODEVALANCHE_REMOTE_PCS_CONNECT_ERRORS = [
  "pc_key_invalid", "pc_key_expired", "pc_key_version", "pc_unreachable", "pc_wrong_identity",
  "pc_key_refused", "pc_update_host", "pc_turned_off_on_host", "pc_host_refused", "pc_store_failed",
] as const
const CODEVALANCHE_REMOTE_PCS_PC_ERRORS = ["pc_unknown", "pc_not_connected", "pc_read_failed", "pc_store_failed"] as const

type CommonError = (typeof CODEVALANCHE_REMOTE_PCS_COMMON_ERRORS)[number]
type CodevalancheRemotePcsConnectRefusal = (typeof CODEVALANCHE_REMOTE_PCS_CONNECT_ERRORS)[number] | CommonError
type CodevalancheRemotePcsPcError = (typeof CODEVALANCHE_REMOTE_PCS_PC_ERRORS)[number] | CommonError
type RemotePcsRefusal<E extends string> = { readonly ok: false; readonly error: E }

/** Part 5: why a write did not (yet) run. */
const CODEVALANCHE_REMOTE_PCS_WRITE_ERRORS = [
  "pc_unknown", "pc_not_connected", "pc_store_failed", "pc_command_invalid",
  "pc_command_unsent", "pc_command_refused", "pc_conversation_unknown", "pc_run_unknown",
] as const
type CodevalancheRemotePcsWriteRefusal = (typeof CODEVALANCHE_REMOTE_PCS_WRITE_ERRORS)[number] | CommonError
const APPROVAL_DECISIONS = ["allowOnce", "allowAlways", "deny"] as const
export type CodevalancheRemotePcApprovalAnswer = (typeof APPROVAL_DECISIONS)[number]
export type CodevalancheRemotePcApproval = {
  readonly approvalId: string
  readonly allowAlways: boolean
  readonly title?: string
  readonly command?: string
}
export type CodevalancheRemotePcQuestion = {
  readonly requestId: string
  readonly questions: readonly {
    readonly id: string
    readonly header?: string
    readonly prompt: string
    /** "unworded": asked without words; `prompt` is empty and the card words it. */
    readonly promptCode?: "unworded"
    readonly multiSelect: boolean
    readonly allowOther: boolean
    readonly options: readonly { readonly id: string; readonly label: string; readonly description?: string }[]
  }[]
}
export type CodevalancheRemotePcAnswers = Readonly<Record<string, { readonly selectedOptionIds?: readonly string[]; readonly freeText?: string }>>
export type CodevalancheDesktopHostRemotePcsWriteAnswer =
  | { readonly ok: true; readonly commandId: string; readonly replayed: boolean; readonly runId?: string }
  | { readonly ok: false; readonly error: "pc_command_unsent" | "pc_command_refused"; readonly commandId: string }
  | RemotePcsRefusal<CodevalancheRemotePcsWriteRefusal>
export type CodevalancheDesktopHostRemotePcsFollowResult =
  | {
      readonly ok: true
      readonly runId: string
      readonly answer: string
      readonly approval: CodevalancheRemotePcApproval | null
      readonly question: CodevalancheRemotePcQuestion | null
      readonly ended: "finished" | "failed" | "cancelled" | null
    }
  | RemotePcsRefusal<CodevalancheRemotePcsPcError | "pc_run_unknown">
export type CodevalancheDesktopHostRemotePcsPendingResult =
  | { readonly ok: true; readonly commands: readonly { readonly commandId: string; readonly kind: "send" | "stop" | "approval" | "question" }[] }
  | RemotePcsRefusal<CodevalancheRemotePcsPcError>
type CodevalancheDesktopHostRemotePcsSendRequest = { readonly pcId: string; readonly conversationId: string; readonly text: string }
export type CodevalancheDesktopHostRemotePcsRunCommand = { readonly pcId: string; readonly runId: string }
export type CodevalancheDesktopHostRemotePcsApprovalCommand = CodevalancheDesktopHostRemotePcsRunCommand & {
  readonly approvalId: string
  readonly decision: CodevalancheRemotePcApprovalAnswer
}
export type CodevalancheDesktopHostRemotePcsQuestionCommand = CodevalancheDesktopHostRemotePcsRunCommand & {
  readonly requestId: string
  readonly answers: CodevalancheRemotePcAnswers
}

/** Part 6: where a new conversation's first run goes ("auto" or a PC id). */
export type CodevalancheRemotePcPlaceReason = "leastBusy" | "thisPcLeastBusy" | "thisPcWithinTie" | "othersBusyOrOffline" | "noOtherPc" | "chosen" | "keptHere"
export type CodevalancheRemotePcCannotRun = "notConnected" | "noFreshLoad" | "busy" | "noProject" | "noModel"
type CodevalancheDesktopHostRemotePcsStartCommand = { readonly target: string; readonly projectRoot: string; readonly modelId: string; readonly text: string }
export type CodevalancheDesktopHostRemotePcsStartAnswer =
  | { readonly ok: true; readonly ranOn: "thisPc"; readonly reason: CodevalancheRemotePcPlaceReason }
  | {
      readonly ok: true
      readonly ranOn: "otherPc"
      readonly reason: CodevalancheRemotePcPlaceReason
      readonly pcId: string
      readonly name: string
      readonly commandId: string
      readonly runId: string
      readonly conversationId?: string
    }
  | { readonly ok: false; readonly error: "pc_cannot_run"; readonly name: string; readonly why: CodevalancheRemotePcCannotRun }
  | { readonly ok: false; readonly error: "pc_command_unsent" | "pc_command_refused"; readonly name: string }
  | RemotePcsRefusal<CodevalancheRemotePcsWriteRefusal>

type CodevalancheDesktopHostRemotePcsConnectRequest = { readonly key: string }
type CodevalancheDesktopHostRemotePcsRenameRequest = { readonly pcId: string; readonly name: string }

export type CodevalancheDesktopHostRemotePcsListOutcome =
  | { readonly ok: true; readonly enabled: boolean; readonly pcs: readonly CodevalancheRemotePcRow[] }
  | RemotePcsRefusal<CommonError>
export type CodevalancheDesktopHostRemotePcsConnectAnswer =
  | { readonly ok: true; readonly pc: CodevalancheRemotePcRow }
  | RemotePcsRefusal<CodevalancheRemotePcsConnectRefusal>
export type CodevalancheDesktopHostRemotePcsCheckOutcome =
  | { readonly ok: true; readonly pc: CodevalancheRemotePcRow | null }
  | RemotePcsRefusal<CodevalancheRemotePcsPcError>
export type CodevalancheDesktopHostRemotePcsChangeOutcome = { readonly ok: true } | RemotePcsRefusal<CodevalancheRemotePcsPcError>
/** Removed here; `confirmed`: the other PC answered that it forgot this one too. */
export type CodevalancheDesktopHostRemotePcsForgetResult = { readonly ok: true; readonly confirmed: boolean } | RemotePcsRefusal<CodevalancheRemotePcsPcError>
export type CodevalancheDesktopHostRemotePcsConversationsResult =
  | {
      readonly ok: true
      readonly workspaces: readonly CodevalancheRemotePcProject[]
      readonly conversations: readonly CodevalancheRemotePcConversation[]
      readonly readAt: number
    }
  | RemotePcsRefusal<CodevalancheRemotePcsPcError>

export const CODEVALANCHE_DESKTOP_HOST_REMOTE_PCS_SCHEMA_IDS = Object.freeze({
  "remotePcs.answerApproval": Object.freeze(["CodevalancheDesktopHostRemotePcsApprovalCommand", "CodevalancheDesktopHostRemotePcsWriteAnswer"]),
  "remotePcs.answerQuestion": Object.freeze(["CodevalancheDesktopHostRemotePcsQuestionCommand", "CodevalancheDesktopHostRemotePcsWriteAnswer"]),
  "remotePcs.discard": Object.freeze(["CodevalancheDesktopHostRemotePcsCommandRef", "CodevalancheDesktopHostRemotePcsChangeOutcome"]),
  "remotePcs.followRun": Object.freeze(["CodevalancheDesktopHostRemotePcsRunCommand", "CodevalancheDesktopHostRemotePcsFollowResult"]),
  "remotePcs.pendingCommands": Object.freeze(["CodevalancheDesktopHostRemotePcsPcRequest", "CodevalancheDesktopHostRemotePcsPendingResult"]),
  "remotePcs.resend": Object.freeze(["CodevalancheDesktopHostRemotePcsCommandRef", "CodevalancheDesktopHostRemotePcsWriteAnswer"]),
  "remotePcs.send": Object.freeze(["CodevalancheDesktopHostRemotePcsSendRequest", "CodevalancheDesktopHostRemotePcsWriteAnswer"]),
  "remotePcs.startRun": Object.freeze(["CodevalancheDesktopHostRemotePcsStartCommand", "CodevalancheDesktopHostRemotePcsStartAnswer"]),
  "remotePcs.stop": Object.freeze(["CodevalancheDesktopHostRemotePcsRunCommand", "CodevalancheDesktopHostRemotePcsWriteAnswer"]),
  "remotePcs.check": Object.freeze(["CodevalancheDesktopHostRemotePcsPcRequest", "CodevalancheDesktopHostRemotePcsCheckOutcome"]),
  "remotePcs.connect": Object.freeze(["CodevalancheDesktopHostRemotePcsConnectRequest", "CodevalancheDesktopHostRemotePcsConnectAnswer"]),
  "remotePcs.forget": Object.freeze(["CodevalancheDesktopHostRemotePcsPcRequest", "CodevalancheDesktopHostRemotePcsForgetResult"]),
  "remotePcs.list": Object.freeze(["CodevalancheDesktopHostRemotePcsListCommand", "CodevalancheDesktopHostRemotePcsListOutcome"]),
  "remotePcs.readConversations": Object.freeze(["CodevalancheDesktopHostRemotePcsPcRequest", "CodevalancheDesktopHostRemotePcsConversationsResult"]),
  "remotePcs.rename": Object.freeze(["CodevalancheDesktopHostRemotePcsRenameRequest", "CodevalancheDesktopHostRemotePcsChangeOutcome"]),
})

const MAX_CONVERSATIONS = 2_000
const MAX_MESSAGES = 20_000
const PAIRING_KEY_MAX_CHARS = 16_384
const STATES = new Set(["connected", "reconnecting", "offline", "waitingForApproval", "removed", "notApproved", "updateHost", "clockSkew", "turnedOffOnHost"])
const LEVELS = new Set(["none", "elevated", "severe"])

function readRecord(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  const keys = Object.keys(value)
  if (keys.some(key => !required.includes(key) && !optional.includes(key))) return null
  if (required.some(key => !keys.includes(key))) return null
  return value as Record<string, unknown>
}

const isText = (value: unknown, maxUnits: number): value is string => typeof value === "string" && value.length <= maxUnits
const isTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER
const isNumberIn = (value: unknown, max: number): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= max

/** The other PC's bridge id: 8 bytes of its pin as lower hex. */
function isCodevalancheRemotePcId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{16}$/u.test(value)
}

/** The rename rule, as Rust's `is_pc_name` (Rust `trim` is Unicode White_Space). */
export function isCodevalancheRemotePcName(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= 64
    && value.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "") === value
    && !/[\p{Cc}‪-‮⁦-⁩]/u.test(value)
}

function isLoad(value: unknown): value is CodevalancheRemotePcLoad {
  const load = readRecord(value, ["overall", "cpuPercent", "memoryAvailableBytes", "memoryTotalBytes", "receivedAt"], ["heaviest"])
  return load !== null && typeof load.overall === "string" && LEVELS.has(load.overall)
    && isNumberIn(load.cpuPercent, 100) && isNumberIn(load.memoryAvailableBytes, Number.MAX_SAFE_INTEGER)
    && isNumberIn(load.memoryTotalBytes, Number.MAX_SAFE_INTEGER) && isTime(load.receivedAt)
    && (!Object.hasOwn(load, "heaviest") || isText(load.heaviest, 120))
}

function isCodevalancheRemotePcRow(value: unknown): value is CodevalancheRemotePcRow {
  const state = value && typeof value === "object" ? (value as { state?: unknown }).state : undefined
  if (typeof state !== "string" || !STATES.has(state)) return false
  const [required, optional]: [string[], string[]] = state === "waitingForApproval" ? [["id", "name", "state"], ["matchNumber"]]
    : state === "connected" ? [["id", "name", "state", "route"], ["load"]]
      : state === "reconnecting" ? [["id", "name", "state", "lostAt"], ["load"]]
        : state === "offline" ? [["id", "name", "state", "lastSeenAt"], ["load"]]
          : [["id", "name", "state"], []]
  const row = readRecord(value, required, optional)
  return row !== null && isCodevalancheRemotePcId(row.id) && isText(row.name, 128)
    && (!Object.hasOwn(row, "matchNumber") || typeof row.matchNumber === "string" && /^[0-9]{4}$/u.test(row.matchNumber))
    && (!Object.hasOwn(row, "route") || row.route === "home" || row.route === "internet")
    && (!Object.hasOwn(row, "lostAt") || isTime(row.lostAt))
    && (!Object.hasOwn(row, "lastSeenAt") || row.lastSeenAt === null || isTime(row.lastSeenAt))
    && (!Object.hasOwn(row, "load") || isLoad(row.load))
}

function isFailure(value: unknown, errors: readonly string[]): boolean {
  const failure = readRecord(value, ["ok", "error"])
  return failure?.ok === false && typeof failure.error === "string"
    && ((CODEVALANCHE_REMOTE_PCS_COMMON_ERRORS as readonly string[]).includes(failure.error) || errors.includes(failure.error))
}

export function isCodevalancheDesktopHostRemotePcsListOutcome(value: unknown): value is CodevalancheDesktopHostRemotePcsListOutcome {
  if (isFailure(value, [])) return true
  const result = readRecord(value, ["ok", "enabled", "pcs"])
  return result?.ok === true && typeof result.enabled === "boolean" && Array.isArray(result.pcs)
    && result.pcs.every(isCodevalancheRemotePcRow) && (result.enabled || result.pcs.length === 0)
}

export function isCodevalancheDesktopHostRemotePcsConnectAnswer(value: unknown): value is CodevalancheDesktopHostRemotePcsConnectAnswer {
  if (isFailure(value, CODEVALANCHE_REMOTE_PCS_CONNECT_ERRORS)) return true
  const result = readRecord(value, ["ok", "pc"])
  return result?.ok === true && isCodevalancheRemotePcRow(result.pc)
}

export function isCodevalancheDesktopHostRemotePcsCheckOutcome(value: unknown): value is CodevalancheDesktopHostRemotePcsCheckOutcome {
  if (isFailure(value, CODEVALANCHE_REMOTE_PCS_PC_ERRORS)) return true
  const result = readRecord(value, ["ok", "pc"])
  return result?.ok === true && (result.pc === null || isCodevalancheRemotePcRow(result.pc))
}

export function isCodevalancheDesktopHostRemotePcsChangeOutcome(value: unknown): value is CodevalancheDesktopHostRemotePcsChangeOutcome {
  if (isFailure(value, CODEVALANCHE_REMOTE_PCS_PC_ERRORS)) return true
  return readRecord(value, ["ok"])?.ok === true
}

export function isCodevalancheDesktopHostRemotePcsForgetResult(value: unknown): value is CodevalancheDesktopHostRemotePcsForgetResult {
  if (isFailure(value, CODEVALANCHE_REMOTE_PCS_PC_ERRORS)) return true
  const result = readRecord(value, ["ok", "confirmed"])
  return result?.ok === true && typeof result.confirmed === "boolean"
}

function isMessage(value: unknown): value is CodevalancheRemotePcMessage {
  const message = readRecord(value, ["id", "role", "body"])
  return message !== null && isText(message.id, 256) && (message.role === "user" || message.role === "assistant") && typeof message.body === "string"
}

function isConversation(value: unknown): value is CodevalancheRemotePcConversation {
  const conversation = readRecord(value, ["id", "workspaceId", "title", "messages"], ["updatedAt"])
  return conversation !== null && isText(conversation.id, 256) && isText(conversation.workspaceId, 256) && isText(conversation.title, 1_024)
    && (!Object.hasOwn(conversation, "updatedAt") || isText(conversation.updatedAt, 64))
    && Array.isArray(conversation.messages) && conversation.messages.length <= MAX_MESSAGES && conversation.messages.every(isMessage)
}

export function isCodevalancheDesktopHostRemotePcsConversationsResult(value: unknown): value is CodevalancheDesktopHostRemotePcsConversationsResult {
  if (isFailure(value, CODEVALANCHE_REMOTE_PCS_PC_ERRORS)) return true
  const result = readRecord(value, ["ok", "workspaces", "conversations", "readAt"])
  return result?.ok === true && isTime(result.readAt)
    && Array.isArray(result.workspaces) && result.workspaces.length <= MAX_CONVERSATIONS
    && result.workspaces.every(workspace => {
      const row = readRecord(workspace, ["id", "name"])
      return row !== null && isText(row.id, 256) && isText(row.name, 256)
    })
    && Array.isArray(result.conversations) && result.conversations.length <= MAX_CONVERSATIONS && result.conversations.every(isConversation)
}

function isCodevalancheDesktopHostRemotePcsConnectRequest(value: unknown): value is CodevalancheDesktopHostRemotePcsConnectRequest {
  const request = readRecord(value, ["key"])
  return request !== null && typeof request.key === "string" && request.key.trim().length > 0 && [...request.key].length <= PAIRING_KEY_MAX_CHARS
}

function isCodevalancheDesktopHostRemotePcsRenameRequest(value: unknown): value is CodevalancheDesktopHostRemotePcsRenameRequest {
  const request = readRecord(value, ["pcId", "name"])
  return request !== null && isCodevalancheRemotePcId(request.pcId) && isCodevalancheRemotePcName(request.name)
}

// ---- Part 5: writes and the live run -------------------------------------

const RUN_ID = /^[A-Za-z0-9_-]{1,128}$/u
const WORD_ID = /^[A-Za-z0-9_-]{1,160}$/u
const COMMAND_ID = /^[A-Za-z0-9_-]{8,128}$/u
const MESSAGE_MAX_CHARS = 100_000
const ANSWER_MAX_CHARS = 2_000_000
/** The size of one page of run events: the command to allow is never cut. */
const APPROVAL_COMMAND_MAX = 262_144
const isRunId = (value: unknown): value is string => typeof value === "string" && RUN_ID.test(value)
const isWordId = (value: unknown): value is string => typeof value === "string" && WORD_ID.test(value)
const isCodevalancheRemotePcCommandId = (value: unknown): value is string => typeof value === "string" && COMMAND_ID.test(value)

export function isCodevalancheDesktopHostRemotePcsWriteAnswer(value: unknown): value is CodevalancheDesktopHostRemotePcsWriteAnswer {
  const done = readRecord(value, ["ok", "commandId", "replayed"], ["runId"])
  if (done?.ok === true) {
    return isCodevalancheRemotePcCommandId(done.commandId) && typeof done.replayed === "boolean" && (!Object.hasOwn(done, "runId") || isRunId(done.runId))
  }
  const pending = readRecord(value, ["ok", "error", "commandId"])
  if (pending) return pending.ok === false && (pending.error === "pc_command_unsent" || pending.error === "pc_command_refused") && isCodevalancheRemotePcCommandId(pending.commandId)
  const failure = readRecord(value, ["ok", "error"])
  return failure !== null && failure.error !== "pc_command_unsent" && failure.error !== "pc_command_refused" && isFailure(value, CODEVALANCHE_REMOTE_PCS_WRITE_ERRORS)
}

function isApproval(value: unknown): value is CodevalancheRemotePcApproval {
  const approval = readRecord(value, ["approvalId", "allowAlways"], ["title", "command"])
  return approval !== null && isWordId(approval.approvalId) && typeof approval.allowAlways === "boolean"
    && (!Object.hasOwn(approval, "title") || isText(approval.title, 500))
    && (!Object.hasOwn(approval, "command") || isText(approval.command, APPROVAL_COMMAND_MAX))
}

function isQuestion(value: unknown): value is CodevalancheRemotePcQuestion {
  const question = readRecord(value, ["requestId", "questions"])
  return question !== null && isWordId(question.requestId) && Array.isArray(question.questions)
    && question.questions.length > 0 && question.questions.length <= 20
    && question.questions.every(item => {
      const row = readRecord(item, ["id", "prompt", "multiSelect", "allowOther", "options"], ["header", "promptCode"])
      return row !== null && isText(row.id, 160) && isText(row.prompt, 4_000)
        && (!Object.hasOwn(row, "header") || isText(row.header, 200))
        && (!Object.hasOwn(row, "promptCode") || row.promptCode === "unworded")
        && typeof row.multiSelect === "boolean" && typeof row.allowOther === "boolean"
        && Array.isArray(row.options) && row.options.length <= 50
        && row.options.every(option => {
          const entry = readRecord(option, ["id", "label"], ["description"])
          return entry !== null && isText(entry.id, 160) && isText(entry.label, 500) && (!Object.hasOwn(entry, "description") || isText(entry.description, 2_000))
        })
    })
}

export function isCodevalancheDesktopHostRemotePcsFollowResult(value: unknown): value is CodevalancheDesktopHostRemotePcsFollowResult {
  if (isFailure(value, [...CODEVALANCHE_REMOTE_PCS_PC_ERRORS, "pc_run_unknown"])) return true
  const result = readRecord(value, ["ok", "runId", "answer", "approval", "question", "ended"])
  return result?.ok === true && isRunId(result.runId) && isText(result.answer, ANSWER_MAX_CHARS)
    && (result.approval === null || isApproval(result.approval))
    && (result.question === null || isQuestion(result.question))
    && (result.ended === null || result.ended === "finished" || result.ended === "failed" || result.ended === "cancelled")
}

export function isCodevalancheDesktopHostRemotePcsPendingResult(value: unknown): value is CodevalancheDesktopHostRemotePcsPendingResult {
  if (isFailure(value, CODEVALANCHE_REMOTE_PCS_PC_ERRORS)) return true
  const result = readRecord(value, ["ok", "commands"])
  return result?.ok === true && Array.isArray(result.commands) && result.commands.length <= 100
    && result.commands.every(command => {
      const row = readRecord(command, ["commandId", "kind"])
      return row !== null && isCodevalancheRemotePcCommandId(row.commandId)
        && (row.kind === "send" || row.kind === "stop" || row.kind === "approval" || row.kind === "question")
    })
}

function isCodevalancheDesktopHostRemotePcsSendRequest(value: unknown): value is CodevalancheDesktopHostRemotePcsSendRequest {
  const request = readRecord(value, ["pcId", "conversationId", "text"])
  return request !== null && isCodevalancheRemotePcId(request.pcId)
    && typeof request.conversationId === "string" && request.conversationId.length > 0 && [...request.conversationId].length <= 256
    && typeof request.text === "string" && request.text.trim().length > 0 && [...request.text].length <= MESSAGE_MAX_CHARS
}

function isCodevalancheDesktopHostRemotePcsRunCommand(value: unknown): value is CodevalancheDesktopHostRemotePcsRunCommand {
  const request = readRecord(value, ["pcId", "runId"])
  return request !== null && isCodevalancheRemotePcId(request.pcId) && isRunId(request.runId)
}

function isCodevalancheDesktopHostRemotePcsApprovalCommand(value: unknown): value is CodevalancheDesktopHostRemotePcsApprovalCommand {
  const request = readRecord(value, ["pcId", "runId", "approvalId", "decision"])
  return request !== null && isCodevalancheRemotePcId(request.pcId) && isRunId(request.runId)
    && isWordId(request.approvalId) && APPROVAL_DECISIONS.some(decision => decision === request.decision)
}

function isCodevalancheDesktopHostRemotePcsQuestionCommand(value: unknown): value is CodevalancheDesktopHostRemotePcsQuestionCommand {
  const request = readRecord(value, ["pcId", "runId", "requestId", "answers"])
  if (!request || !isCodevalancheRemotePcId(request.pcId) || !isRunId(request.runId) || !isWordId(request.requestId)) return false
  const answers = request.answers
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return false
  const entries = Object.entries(answers)
  return entries.length > 0 && entries.length <= 20 && entries.every(([id, answer]) => {
    const row = readRecord(answer, [], ["selectedOptionIds", "freeText"])
    return [...id].length <= 160 && row !== null && Object.keys(row).length > 0
      && (!Object.hasOwn(row, "selectedOptionIds") || Array.isArray(row.selectedOptionIds) && row.selectedOptionIds.length <= 50 && row.selectedOptionIds.every(option => isText(option, 160)))
      && (!Object.hasOwn(row, "freeText") || isText(row.freeText, 10_000))
  })
}

const PLACE_REASONS = new Set(["leastBusy", "thisPcLeastBusy", "thisPcWithinTie", "othersBusyOrOffline", "noOtherPc", "chosen", "keptHere"])
const CANNOT_RUN = new Set(["notConnected", "noFreshLoad", "busy", "noProject", "noModel"])

export function isCodevalancheDesktopHostRemotePcsStartAnswer(value: unknown): value is CodevalancheDesktopHostRemotePcsStartAnswer {
  const here = readRecord(value, ["ok", "ranOn", "reason"])
  if (here) return here.ok === true && here.ranOn === "thisPc" && typeof here.reason === "string" && PLACE_REASONS.has(here.reason)
  const there = readRecord(value, ["ok", "ranOn", "reason", "pcId", "name", "commandId", "runId"], ["conversationId"])
  if (there) {
    return there.ok === true && there.ranOn === "otherPc" && typeof there.reason === "string" && PLACE_REASONS.has(there.reason)
      && isCodevalancheRemotePcId(there.pcId) && isText(there.name, 128) && isCodevalancheRemotePcCommandId(there.commandId) && isRunId(there.runId)
      && (!Object.hasOwn(there, "conversationId") || isText(there.conversationId, 256))
  }
  const cannot = readRecord(value, ["ok", "error", "name", "why"])
  if (cannot) return cannot.ok === false && cannot.error === "pc_cannot_run" && isText(cannot.name, 128) && typeof cannot.why === "string" && CANNOT_RUN.has(cannot.why)
  const unsure = readRecord(value, ["ok", "error", "name"])
  if (unsure) return unsure.ok === false && (unsure.error === "pc_command_unsent" || unsure.error === "pc_command_refused") && isText(unsure.name, 128)
  const failure = readRecord(value, ["ok", "error"])
  return failure !== null && failure.error !== "pc_command_unsent" && failure.error !== "pc_command_refused" && isFailure(value, CODEVALANCHE_REMOTE_PCS_WRITE_ERRORS)
}

function isCodevalancheDesktopHostRemotePcsStartCommand(value: unknown): value is CodevalancheDesktopHostRemotePcsStartCommand {
  const request = readRecord(value, ["target", "projectRoot", "modelId", "text"])
  return request !== null && (request.target === "auto" || isCodevalancheRemotePcId(request.target))
    && typeof request.projectRoot === "string" && request.projectRoot.trim().length > 0 && [...request.projectRoot].length <= 4_096
    && typeof request.modelId === "string" && request.modelId.length > 0 && [...request.modelId].length <= 256
    && typeof request.text === "string" && request.text.trim().length > 0 && [...request.text].length <= MESSAGE_MAX_CHARS
}

/** What each command accepts, read by the parity corpus shared with the shell. */
export const CODEVALANCHE_REMOTE_PCS_REQUEST_GUARDS = {
  isCodevalancheDesktopHostRemotePcsRenameRequest,
  isCodevalancheDesktopHostRemotePcsConnectRequest,
  isCodevalancheDesktopHostRemotePcsSendRequest,
  isCodevalancheDesktopHostRemotePcsRunCommand,
  isCodevalancheDesktopHostRemotePcsApprovalCommand,
  isCodevalancheDesktopHostRemotePcsQuestionCommand,
  isCodevalancheDesktopHostRemotePcsStartCommand,
} as const
