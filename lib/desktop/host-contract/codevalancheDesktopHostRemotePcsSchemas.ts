import type { DesktopHostArgs } from "../../generated/contracts/desktop-host/index.ts"
import type { PcConnected } from "../../generated/contracts/desktop-host/pc-connect-view.ts"
import {
  RUN_FIELDS,
  APPROVAL_FIELDS, APPROVAL_COMMAND_MAX,
  QUESTION_FIELDS, ANSWER_FIELDS, QUESTIONS_MAX, OPTIONS_MAX, ANSWER_ID_MAX, ANSWER_TEXT_MAX,
  PcLocalStartKeys, PcRemoteStartKeys, PcRemoteStartOptional, type PcLocalStart, type PcRemoteStart, PLACE_REASONS, CANNOT_RUN,
  APPROVAL_CARD, APPROVAL_CARD_OPTIONAL, QUESTION_CARD, QUESTION_ROW, QUESTION_ROW_OPTIONAL, OPTION_ROW, OPTION_ROW_OPTIONAL,
  CARD_TITLE_MAX, PROMPT_MAX, HEADER_MAX, LABEL_MAX, DESCRIPTION_MAX, UNWORDED,
  COMMON_ERRORS, CONNECT_ERRORS, DECISIONS, LEVELS, PAIRING_KEY_MAX_CHARS, PC_ERRORS, STATES, WRITE_ERRORS,
  COMMAND_ERRORS, CANNOT_RUN_ERROR, RUN_UNKNOWN,
  PcFollowKeys, type PcFollow, runEnds, ANSWER_MAX_CHARS,
  PcConversationsKeys, PcConversationKeys, PcConversationOptional, PcWorkspaceKeys, PcMessageKeys,
  MAX_CONVERSATIONS, MAX_MESSAGES, messageRoles, type PcWorkspace, type PcConversation, type PcConversations, type PcMessage,
  PcCheckedKeys, type PcChecked, PcListKeys, type PcList, displayNameScalars,
  PcChangedKeys, PcForgottenKeys, PcPendingKeys, PcWaitingCommandKeys, pendingKinds, pendingLimit,
  type PcChanged, type PcForgotten, type PcPending,
  PcSentKeys, PcSentOptional, PcUnsentKeys, pendingErrors, type PcSent, type PcUnsent,
} from "../../generated/contracts/desktop-host/pc-receipts.ts"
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

export type { PcConversation as CodevalancheRemotePcConversation, PcWorkspace as CodevalancheRemotePcProject }

type CommonError = (typeof COMMON_ERRORS)[number]
type CodevalancheRemotePcsConnectRefusal = (typeof CONNECT_ERRORS)[number] | CommonError
type CodevalancheRemotePcsPcError = (typeof PC_ERRORS)[number] | CommonError
type RemotePcsRefusal<E extends string> = { readonly ok: false; readonly error: E }

/** Part 5: why a write did not (yet) run. */
type CodevalancheRemotePcsWriteRefusal = (typeof WRITE_ERRORS)[number] | CommonError
export type CodevalancheRemotePcApprovalAnswer = (typeof DECISIONS)[number]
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
    readonly promptCode?: typeof UNWORDED
    readonly multiSelect: boolean
    readonly allowOther: boolean
    readonly options: readonly { readonly id: string; readonly label: string; readonly description?: string }[]
  }[]
}
export type CodevalancheRemotePcAnswers = Readonly<Record<string, { readonly selectedOptionIds?: readonly string[]; readonly freeText?: string }>>
export type CodevalancheDesktopHostRemotePcsWriteAnswer =
  | PcSent
  | PcUnsent
  | RemotePcsRefusal<CodevalancheRemotePcsWriteRefusal>
export type CodevalancheDesktopHostRemotePcsFollowResult =
  | PcFollow<CodevalancheRemotePcApproval, CodevalancheRemotePcQuestion>
  | RemotePcsRefusal<CodevalancheRemotePcsPcError | typeof RUN_UNKNOWN>
export type CodevalancheDesktopHostRemotePcsPendingResult =
  | PcPending
  | RemotePcsRefusal<CodevalancheRemotePcsPcError>
type CodevalancheDesktopHostRemotePcsSendRequest = DesktopHostArgs<"remote_pcs_send">["request"]
export type CodevalancheDesktopHostRemotePcsRunCommand = {
  readonly [K in typeof RUN_FIELDS[number]]: string
}
export type CodevalancheDesktopHostRemotePcsApprovalCommand = {
  readonly [K in typeof APPROVAL_FIELDS[number]]: K extends "decision" ? CodevalancheRemotePcApprovalAnswer : string
}
export type CodevalancheDesktopHostRemotePcsQuestionCommand = {
  readonly [K in typeof QUESTION_FIELDS[number]]: K extends "answers" ? CodevalancheRemotePcAnswers : string
}

/** Part 6: where a new conversation's first run goes ("auto" or a PC id). */
export type CodevalancheRemotePcPlaceReason = typeof PLACE_REASONS[number]
export type CodevalancheRemotePcCannotRun = typeof CANNOT_RUN[number]
type CodevalancheDesktopHostRemotePcsStartCommand = DesktopHostArgs<"remote_pcs_start_run">["request"]
export type CodevalancheDesktopHostRemotePcsStartAnswer =
  | PcLocalStart
  | PcRemoteStart
  | { readonly ok: false; readonly error: typeof CANNOT_RUN_ERROR; readonly name: string; readonly why: CodevalancheRemotePcCannotRun }
  | { readonly ok: false; readonly error: typeof COMMAND_ERRORS[number]; readonly name: string }
  | RemotePcsRefusal<CodevalancheRemotePcsWriteRefusal>

type CodevalancheDesktopHostRemotePcsConnectRequest = { readonly key: string }
type CodevalancheDesktopHostRemotePcsRenameRequest = { readonly pcId: string; readonly name: string }

export type CodevalancheDesktopHostRemotePcsListOutcome =
  | PcList<CodevalancheRemotePcRow>
  | RemotePcsRefusal<CommonError>
export type CodevalancheDesktopHostRemotePcsConnectAnswer =
  | PcConnected<CodevalancheRemotePcRow>
  | RemotePcsRefusal<CodevalancheRemotePcsConnectRefusal>
export type CodevalancheDesktopHostRemotePcsCheckOutcome =
  | PcChecked<CodevalancheRemotePcRow>
  | RemotePcsRefusal<CodevalancheRemotePcsPcError>
export type CodevalancheDesktopHostRemotePcsChangeOutcome = PcChanged | RemotePcsRefusal<CodevalancheRemotePcsPcError>
/** Removed here; `confirmed`: the other PC answered that it forgot this one too. */
export type CodevalancheDesktopHostRemotePcsForgetResult = PcForgotten | RemotePcsRefusal<CodevalancheRemotePcsPcError>
export type CodevalancheDesktopHostRemotePcsConversationsResult =
  | PcConversations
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

function readRecord<const Required extends string, const Optional extends string = never>(
  value: unknown, required: readonly Required[], optional: readonly Optional[] = [],
): (Record<Required, unknown> & Partial<Record<Optional, unknown>>) | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) return null
  const keys = Object.keys(value)
  const known: readonly string[] = [...required, ...optional]
  if (keys.some(key => !known.includes(key))) return null
  if (required.some(key => !keys.includes(key))) return null
  return value as Record<Required, unknown> & Partial<Record<Optional, unknown>>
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
  return load !== null && typeof load.overall === "string" && LEVELS.some(level => level === load.overall)
    && isNumberIn(load.cpuPercent, 100) && isNumberIn(load.memoryAvailableBytes, Number.MAX_SAFE_INTEGER)
    && isNumberIn(load.memoryTotalBytes, Number.MAX_SAFE_INTEGER) && isTime(load.receivedAt)
    && (!Object.hasOwn(load, "heaviest") || isText(load.heaviest, 120))
}

function isCodevalancheRemotePcRow(value: unknown): value is CodevalancheRemotePcRow {
  const state = value && typeof value === "object" ? (value as { state?: unknown }).state : undefined
  if (typeof state !== "string" || !STATES.some(known => known === state)) return false
  const [required, optional]: [string[], string[]] = state === "waitingForApproval" ? [["id", "name", "state"], ["matchNumber"]]
    : state === "connected" ? [["id", "name", "state", "route"], ["load"]]
      : state === "reconnecting" ? [["id", "name", "state", "lostAt"], ["load"]]
        : state === "offline" ? [["id", "name", "state", "lastSeenAt"], ["load"]]
          : [["id", "name", "state"], []]
  const row = readRecord(value, required, optional)
  return row !== null && isCodevalancheRemotePcId(row.id) && isText(row.name, 2 * displayNameScalars)
    && (!Object.hasOwn(row, "matchNumber") || typeof row.matchNumber === "string" && /^[0-9]{4}$/u.test(row.matchNumber))
    && (!Object.hasOwn(row, "route") || row.route === "home" || row.route === "internet")
    && (!Object.hasOwn(row, "lostAt") || isTime(row.lostAt))
    && (!Object.hasOwn(row, "lastSeenAt") || row.lastSeenAt === null || isTime(row.lastSeenAt))
    && (!Object.hasOwn(row, "load") || isLoad(row.load))
}

function isFailure(value: unknown, errors: readonly string[]): boolean {
  const failure = readRecord(value, ["ok", "error"])
  return failure?.ok === false && typeof failure.error === "string"
    && ((COMMON_ERRORS as readonly string[]).includes(failure.error) || errors.includes(failure.error))
}

export function isCodevalancheDesktopHostRemotePcsListOutcome(value: unknown): value is CodevalancheDesktopHostRemotePcsListOutcome {
  if (isFailure(value, [])) return true
  const result = readRecord(value, PcListKeys)
  return result?.ok === true && typeof result.enabled === "boolean" && Array.isArray(result.pcs)
    && result.pcs.every(isCodevalancheRemotePcRow) && (result.enabled || result.pcs.length === 0)
}

export function isCodevalancheDesktopHostRemotePcsConnectAnswer(value: unknown): value is CodevalancheDesktopHostRemotePcsConnectAnswer {
  if (isFailure(value, CONNECT_ERRORS)) return true
  const result = readRecord(value, ["ok", "pc"])
  return result?.ok === true && isCodevalancheRemotePcRow(result.pc)
}

export function isCodevalancheDesktopHostRemotePcsCheckOutcome(value: unknown): value is CodevalancheDesktopHostRemotePcsCheckOutcome {
  if (isFailure(value, PC_ERRORS)) return true
  const result = readRecord(value, PcCheckedKeys)
  return result?.ok === true && (result.pc === null || isCodevalancheRemotePcRow(result.pc))
}

export function isCodevalancheDesktopHostRemotePcsChangeOutcome(value: unknown): value is CodevalancheDesktopHostRemotePcsChangeOutcome {
  if (isFailure(value, PC_ERRORS)) return true
  return readRecord(value, PcChangedKeys)?.ok === true
}

export function isCodevalancheDesktopHostRemotePcsForgetResult(value: unknown): value is CodevalancheDesktopHostRemotePcsForgetResult {
  if (isFailure(value, PC_ERRORS)) return true
  const result = readRecord(value, PcForgottenKeys)
  return result?.ok === true && typeof result.confirmed === "boolean"
}

function isMessage(value: unknown): value is PcMessage {
  const message = readRecord(value, PcMessageKeys)
  return message !== null && isText(message.id, 256) && messageRoles.some(role => role === message.role) && typeof message.body === "string"
}

function isConversation(value: unknown): value is PcConversation {
  const conversation = readRecord(value, PcConversationKeys, PcConversationOptional)
  return conversation !== null && isText(conversation.id, 256) && isText(conversation.workspaceId, 256) && isText(conversation.title, 1_024)
    && (!Object.hasOwn(conversation, "updatedAt") || isText(conversation.updatedAt, 64))
    && Array.isArray(conversation.messages) && conversation.messages.length <= MAX_MESSAGES && conversation.messages.every(isMessage)
}

export function isCodevalancheDesktopHostRemotePcsConversationsResult(value: unknown): value is CodevalancheDesktopHostRemotePcsConversationsResult {
  if (isFailure(value, PC_ERRORS)) return true
  const result = readRecord(value, PcConversationsKeys)
  return result?.ok === true && isTime(result.readAt)
    && Array.isArray(result.workspaces) && result.workspaces.length <= MAX_CONVERSATIONS
    && result.workspaces.every(workspace => {
      const row = readRecord(workspace, PcWorkspaceKeys)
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
const isRunId = (value: unknown): value is string => typeof value === "string" && RUN_ID.test(value)
const isWordId = (value: unknown): value is string => typeof value === "string" && WORD_ID.test(value)
const isCodevalancheRemotePcCommandId = (value: unknown): value is string => typeof value === "string" && COMMAND_ID.test(value)

export function isCodevalancheDesktopHostRemotePcsWriteAnswer(value: unknown): value is CodevalancheDesktopHostRemotePcsWriteAnswer {
  const done = readRecord(value, PcSentKeys, PcSentOptional)
  if (done?.ok === true) {
    return isCodevalancheRemotePcCommandId(done.commandId) && typeof done.replayed === "boolean" && (!Object.hasOwn(done, "runId") || isRunId(done.runId))
  }
  const pending = readRecord(value, PcUnsentKeys)
  if (pending) return pending.ok === false && pendingErrors.some(error => pending.error === error) && isCodevalancheRemotePcCommandId(pending.commandId)
  const failure = readRecord(value, ["ok", "error"])
  return failure !== null && !pendingErrors.some(error => failure.error === error) && isFailure(value, WRITE_ERRORS)
}

function isApproval(value: unknown): value is CodevalancheRemotePcApproval {
  const approval = readRecord(value, APPROVAL_CARD, APPROVAL_CARD_OPTIONAL)
  return approval !== null && isWordId(approval.approvalId) && typeof approval.allowAlways === "boolean"
    && (!Object.hasOwn(approval, "title") || isText(approval.title, CARD_TITLE_MAX))
    && (!Object.hasOwn(approval, "command") || isText(approval.command, APPROVAL_COMMAND_MAX))
}

function isQuestion(value: unknown): value is CodevalancheRemotePcQuestion {
  const question = readRecord(value, QUESTION_CARD)
  return question !== null && isWordId(question.requestId) && Array.isArray(question.questions)
    && question.questions.length > 0 && question.questions.length <= QUESTIONS_MAX
    && question.questions.every(item => {
      const row = readRecord(item, QUESTION_ROW, QUESTION_ROW_OPTIONAL)
      return row !== null && isText(row.id, ANSWER_ID_MAX) && isText(row.prompt, PROMPT_MAX)
        && (!Object.hasOwn(row, "header") || isText(row.header, HEADER_MAX))
        && (!Object.hasOwn(row, "promptCode") || row.promptCode === UNWORDED)
        && typeof row.multiSelect === "boolean" && typeof row.allowOther === "boolean"
        && Array.isArray(row.options) && row.options.length <= OPTIONS_MAX
        && row.options.every(option => {
          const entry = readRecord(option, OPTION_ROW, OPTION_ROW_OPTIONAL)
          return entry !== null && isText(entry.id, ANSWER_ID_MAX) && isText(entry.label, LABEL_MAX) && (!Object.hasOwn(entry, "description") || isText(entry.description, DESCRIPTION_MAX))
        })
    })
}

export function isCodevalancheDesktopHostRemotePcsFollowResult(value: unknown): value is CodevalancheDesktopHostRemotePcsFollowResult {
  if (isFailure(value, [...PC_ERRORS, RUN_UNKNOWN])) return true
  const result = readRecord(value, PcFollowKeys)
  return result?.ok === true && isRunId(result.runId) && isText(result.answer, ANSWER_MAX_CHARS)
    && (result.approval === null || isApproval(result.approval))
    && (result.question === null || isQuestion(result.question))
    && (result.ended === null || runEnds.some(end => end === result.ended))
}

export function isCodevalancheDesktopHostRemotePcsPendingResult(value: unknown): value is CodevalancheDesktopHostRemotePcsPendingResult {
  if (isFailure(value, PC_ERRORS)) return true
  const result = readRecord(value, PcPendingKeys)
  return result?.ok === true && Array.isArray(result.commands) && result.commands.length <= pendingLimit
    && result.commands.every(command => {
      const row = readRecord(command, PcWaitingCommandKeys)
      return row !== null && isCodevalancheRemotePcCommandId(row.commandId)
        && pendingKinds.some(kind => row.kind === kind)
    })
}

function isCodevalancheDesktopHostRemotePcsSendRequest(value: unknown): value is CodevalancheDesktopHostRemotePcsSendRequest {
  const request = readRecord(value, ["pcId", "conversationId", "text"])
  return request !== null && isCodevalancheRemotePcId(request.pcId)
    && typeof request.conversationId === "string" && request.conversationId.length > 0 && [...request.conversationId].length <= 256
    && typeof request.text === "string" && request.text.trim().length > 0 && [...request.text].length <= MESSAGE_MAX_CHARS
}

function isCodevalancheDesktopHostRemotePcsRunCommand(value: unknown): value is CodevalancheDesktopHostRemotePcsRunCommand {
  const request = readRecord(value, RUN_FIELDS)
  return request !== null && isCodevalancheRemotePcId(request.pcId) && isRunId(request.runId)
}

function isCodevalancheDesktopHostRemotePcsApprovalCommand(value: unknown): value is CodevalancheDesktopHostRemotePcsApprovalCommand {
  const request = readRecord(value, APPROVAL_FIELDS)
  return request !== null && isCodevalancheRemotePcId(request.pcId) && isRunId(request.runId)
    && isWordId(request.approvalId) && DECISIONS.some(decision => decision === request.decision)
}

function isCodevalancheDesktopHostRemotePcsQuestionCommand(value: unknown): value is CodevalancheDesktopHostRemotePcsQuestionCommand {
  const request = readRecord(value, QUESTION_FIELDS)
  if (!request || !isCodevalancheRemotePcId(request.pcId) || !isRunId(request.runId) || !isWordId(request.requestId)) return false
  const answers = request.answers
  if (!answers || typeof answers !== "object" || Array.isArray(answers)) return false
  const entries = Object.entries(answers)
  return entries.length > 0 && entries.length <= QUESTIONS_MAX && entries.every(([id, answer]) => {
    const row = readRecord(answer, [], ANSWER_FIELDS)
    return [...id].length <= ANSWER_ID_MAX && row !== null && Object.keys(row).length > 0
      && (!Object.hasOwn(row, "selectedOptionIds") || Array.isArray(row.selectedOptionIds) && row.selectedOptionIds.length <= OPTIONS_MAX && row.selectedOptionIds.every(option => isText(option, ANSWER_ID_MAX)))
      && (!Object.hasOwn(row, "freeText") || isText(row.freeText, ANSWER_TEXT_MAX))
  })
}

export function isCodevalancheDesktopHostRemotePcsStartAnswer(value: unknown): value is CodevalancheDesktopHostRemotePcsStartAnswer {
  const here = readRecord(value, PcLocalStartKeys)
  if (here) return here.ok === true && here.ranOn === "thisPc" && typeof here.reason === "string" && PLACE_REASONS.some(word => word === here.reason)
  const there = readRecord(value, PcRemoteStartKeys, PcRemoteStartOptional)
  if (there) {
    return there.ok === true && there.ranOn === "otherPc" && typeof there.reason === "string" && PLACE_REASONS.some(word => word === there.reason)
      && isCodevalancheRemotePcId(there.pcId) && isText(there.name, 128) && isCodevalancheRemotePcCommandId(there.commandId) && isRunId(there.runId)
      && (!Object.hasOwn(there, "conversationId") || isText(there.conversationId, 256))
  }
  const cannot = readRecord(value, ["ok", "error", "name", "why"])
  if (cannot) return cannot.ok === false && cannot.error === CANNOT_RUN_ERROR && isText(cannot.name, 128) && typeof cannot.why === "string" && CANNOT_RUN.some(word => word === cannot.why)
  const unsure = readRecord(value, ["ok", "error", "name"])
  if (unsure) return unsure.ok === false && COMMAND_ERRORS.some(error => error === unsure.error) && isText(unsure.name, 128)
  const failure = readRecord(value, ["ok", "error"])
  return failure !== null && !pendingErrors.some(error => failure.error === error) && isFailure(value, WRITE_ERRORS)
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
