// Lot G — G1 (UI-14 part 2): a failure says what failed in the reader's words and,
// when the server said why, the reason after it. A generic sentence must not
// hide a cause the person can act on ("the name is taken"). A machine code
// (`run_terminal:…`, `rename_refused`) is not such a cause and stays hidden,
// and a transport error's own text is not the server's word either.
import {
  translateCodevalancheStudio,
  type CodevalancheStudioDisplayMessage,
  type CodevalancheStudioLocaleKey,
} from "../../../lib/localization/codevalancheStudioLocalization.ts"
import {
  formatCodevalancheAgentUserFacingError,
  readCodevalancheAgentFailureSentenceKey,
} from "../../../lib/agent/codevalancheAgentErrorPresentation.ts"
import {
  formatCodevalancheVisibleFailureSentence,
  joinCodevalancheFailureDetail,
  presentCodevalancheFailure,
  toCodevalancheFailureNotice,
  type CodevalancheFailureText,
} from "../../../lib/agent/codevalancheUserFacingFailure.ts"
import { localizeCodevalancheFailure, localizeCodevalancheFailureReason, readCodevalancheServiceFailureKey } from "../../../lib/localization/codevalancheLocalizedFailure.ts"

const MACHINE_CODE = /^[\w.:/-]+$/u
const REASON_LIMIT = 240
type StudioTranslate = (key: CodevalancheStudioLocaleKey, values?: Readonly<Record<string, string | number>>) => string

/** The server's reason as a person reads it, or null: no text, or only a code. */
export function readCodevalancheStudioFailureReason(value: unknown): string | null {
  if (typeof value !== "string") return null
  const line = value.split(/\r?\n/u).map((part) => part.trim()).find(Boolean)
  if (!line || MACHINE_CODE.test(line)) return null
  return line.length > REASON_LIMIT ? `${line.slice(0, REASON_LIMIT - 1)}…` : line
}

/**
 * A refusal the server explained. `message` stays what callers always saw;
 * `serverReason` is the server's own words, read by the Studio's catches.
 */
export class CodevalancheStudioServerRefusalError extends Error {
  readonly serverReason: string | null

  constructor(message: string, serverError: unknown) {
    super(message)
    this.name = "CodevalancheStudioServerRefusalError"
    this.serverReason = readCodevalancheStudioFailureReason(serverError)
  }
}

/** The reason an error carries from the server, if any (never its own message). */
export function readCodevalancheStudioServerReason(error: unknown): string | null {
  if (!(error instanceof Error) || !("serverReason" in error)) return null
  return readCodevalancheStudioFailureReason((error as { serverReason?: unknown }).serverReason)
}

export function formatCodevalancheStudioFailure(
  key: CodevalancheStudioLocaleKey,
  reason: string | null | undefined,
  translate: (key: CodevalancheStudioLocaleKey, values?: Readonly<Record<string, string | number>>) => string = translateCodevalancheStudio,
): string {
  const message = translate(key)
  // A refusal's reason in the reader's words; one we cannot say in them is left out
  // rather than replaced by retry advice (retrying does not undo a refusal).
  const localizedReason = localizeCodevalancheFailureReason(reason, translate)
  return localizedReason ? translate("studio.controls.failureWithReason", { message, reason: localizedReason }) : message
}

// #94: a refused project deletion names why in the reader's words. Nothing was
// deleted in any of these cases; the server's own detail is a machine code.
const PROJECT_DELETE_REFUSAL_KEYS: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  project_delete_running: "studio.controls.confirm.projectDeleteRunning",
  project_delete_busy: "studio.controls.confirm.projectDeleteBusy",
  project_delete_links_present: "studio.controls.confirm.projectDeleteUnsafe",
  project_delete_unsafe_path: "studio.controls.confirm.projectDeleteUnsafe",
}

/** Why the server refused to delete a project, as a sentence, or its own reason. */
export function describeCodevalancheStudioProjectDeleteRefusal(
  payload: { code?: unknown; error?: unknown },
  translate: (key: CodevalancheStudioLocaleKey) => string = translateCodevalancheStudio,
): unknown {
  const key = typeof payload.code === "string" ? PROJECT_DELETE_REFUSAL_KEYS[payload.code] : undefined
  // A refusal with only a machine code (or none) still says what to do next
  // instead of leaving the bare "Could not delete the project." on screen.
  if (key) return translate(key)
  return readCodevalancheStudioFailureReason(payload.error) ?? translate("studio.controls.confirm.projectDeleteRetry")
}

export function formatCodevalancheStudioProjectRenameFailure(
  payload: { code?: unknown; error?: unknown },
  attemptedName: string,
  translate: (key: CodevalancheStudioLocaleKey, values?: Readonly<Record<string, string | number>>) => string = translateCodevalancheStudio,
): string {
  if (payload.code === "workspace_name_taken") {
    return translate("studio.controls.failureWithReason", {
      message: translate("studio.controls.projectMenu.renameFailed"),
      reason: translate("studio.controls.projectMenu.nameTaken", { name: attemptedName }),
    })
  }
  const reason = readCodevalancheStudioFailureReason(payload.error)
  return formatCodevalancheStudioFailure("studio.controls.projectMenu.renameFailed", reason, translate)
}

/**
 * #155 (12 Oct 2026): a failure as three separate things -- the sentence the
 * person reads, in their language; the machine code, for an "Error code:" line
 * and a bug report, never inside the sentence; and text a tool wrote (git's
 * output), for a Details fold. Measured (r13 audit): 46 sites threw
 * `payload.error || <the reader's sentence>`, so whatever the server sent --
 * `queue_pause_failed:snapshot_unavailable`, `codevalanche_git_read_model_…: <git
 * output>`, English prose -- was shown instead of the sentence.
 */
export type CodevalancheStudioFailureText = Readonly<{
  sentence: string
  code: string | null
  detail: string | null
}>

// A snake_case code, alone or followed by ":" and a sub-code or a tool's words.
const FAILURE_CODE_TEXT = /^([a-z][a-z0-9]*(?:_[a-z0-9]+)+)(?::\s*([\s\S]*))?$/u

// The codes that already have a sentence in the Studio bundles, said the same
// way wherever they surface (the Stop button says the first one too).
const STUDIO_FAILURE_CODE_KEYS: Readonly<Record<string, CodevalancheStudioLocaleKey>> = {
  queue_pause_failed: "studio.runRefusal.queuePauseFailed",
  git_not_installed: "studio.git.notInstalled",
  // 14 Nov 2026 (1.1.69.1): a project deleted while its tab stayed open. The
  // native routes say `workspace_not_found` (404); the reader sees why, never "(404)" or "(500)".
  workspace_not_found: "studio.conversation.projectGone",
}

function splitCodevalancheStudioFailureText(text: string): { head: string | null; code: string | null; detail: string | null } {
  const value = text.trim()
  const match = FAILURE_CODE_TEXT.exec(value)
  if (!match) return { head: null, code: null, detail: value || null }
  const rest = (match[2] ?? "").trim()
  if (rest && MACHINE_CODE.test(rest)) return { head: match[1]!, code: `${match[1]}:${rest}`, detail: null }
  return { head: match[1]!, code: match[1]!, detail: rest || null }
}

/**
 * #155 (b), (d): a failed request's payload (`{ code?, error? }`) read by the one
 * rule. A code with a sentence of its own reads as that sentence; any other code
 * reads as the caller's `fallback` (already translated); the server's own text
 * is kept apart in `detail`.
 */
export function describeCodevalancheStudioRequestFailure(
  payload: unknown,
  fallback: string,
  translate: StudioTranslate = translateCodevalancheStudio,
): CodevalancheStudioFailureText {
  const record = payload && typeof payload === "object" ? payload as { code?: unknown; errorCode?: unknown; error?: unknown } : {}
  const parsed = splitCodevalancheStudioFailureText(typeof record.error === "string" ? record.error : "")
  // The native routes name their code `errorCode` (`Response::from_error`), others `code`.
  const named = typeof record.code === "string" ? record.code : typeof record.errorCode === "string" ? record.errorCode : null
  const payloadCode = named !== null && FAILURE_CODE_TEXT.test(named.trim()) ? named.trim() : null
  const key = STUDIO_FAILURE_CODE_KEYS[payloadCode ?? parsed.head ?? ""]
    ?? readCodevalancheServiceFailureKey(payloadCode ?? parsed.code)
  if (key) return { sentence: translate(key), code: payloadCode ?? parsed.code, detail: null }
  return { sentence: fallback, code: payloadCode ?? parsed.code, detail: parsed.detail }
}

/**
 * #155 (b): a refused request; `code` is the server's machine code, kept for details and logs.
 * #191: `failure` is the same refusal as a catch shows it -- the sentence alone, with the
 * code and the server's words in a collapsed Details (`presentCodevalancheFailure`).
 */
export class CodevalancheStudioRequestError extends CodevalancheStudioServerRefusalError {
  readonly code: string | null
  readonly detail: string | null
  readonly failure: CodevalancheFailureText

  constructor(failure: CodevalancheStudioFailureText, message: string, reason: string | null) {
    super(message, reason)
    this.name = "CodevalancheStudioRequestError"
    this.code = failure.code
    this.detail = failure.detail
    this.failure = { sentence: failure.sentence, code: null, detail: joinCodevalancheFailureDetail(failure.code, failure.detail ?? reason) }
  }
}

/**
 * #155 (b): what a Studio site throws when its request fails, in place of
 * `new Error(payload.error || fallback)`. The message is the reader's sentence;
 * a server's real words (never a code) follow it as the reason, the Lot G way.
 */
export function createCodevalancheStudioRequestError(
  payload: unknown,
  fallback: string,
  translate: StudioTranslate = translateCodevalancheStudio,
): CodevalancheStudioRequestError {
  const failure = describeCodevalancheStudioRequestFailure(payload, fallback, translate)
  const reason = failure.sentence === fallback ? localizeCodevalancheFailureReason(readCodevalancheStudioFailureReason(failure.detail), translate) : null
  const message = reason ? translate("studio.controls.failureWithReason", { message: failure.sentence, reason }) : failure.sentence
  return new CodevalancheStudioRequestError(failure, message, reason)
}

/**
 * #191: a caught failure as the Studio's error bars hold it -- the bare sentence
 * when nothing technical stands behind it, else the worded failure whose Details
 * (a server's words, a code, `Error.message`) stay folded. Replaces
 * `error instanceof Error ? error.message : <sentence>`, which showed the machine's
 * English and kept the reader's sentence only as the fallback.
 */
export function presentCodevalancheStudioFailure(
  cause: unknown,
  fallbackSentence: string,
  options?: { readonly replaceOwnSentence?: boolean },
): CodevalancheStudioDisplayMessage {
  // A menu replaces a generic update failure with the action it attempted.
  // Keep a specific remedy, including a transport timeout thrown before HTTP.
  const key = cause instanceof Error && "code" in cause ? readCodevalancheServiceFailureKey(cause.code) : undefined
  if (key && cause instanceof CodevalancheStudioRequestError) return displayCodevalancheStudioFailure(cause.failure)
  return displayCodevalancheStudioFailure(presentCodevalancheFailure(cause, key ? translateCodevalancheStudio(key) : fallbackSentence, options))
}

/** #191: a worded failure as an error bar holds it (the bare sentence when no Details stand behind it). */
export function displayCodevalancheStudioFailure(failure: CodevalancheFailureText): CodevalancheStudioDisplayMessage {
  return toCodevalancheFailureNotice(failure)
}

/**
 * #155 (a): a failure that reached the chat header as text. A code -- alone, or
 * with a sub-code or a tool's words after it -- reads as its sentence (the Studio's
 * own, or the run failure class's), else as the neutral `studio.failure.generic`;
 * the code goes on its own line. Words are kept as they were written.
 */
export function describeCodevalancheStudioFailureText(
  text: string,
  translate: StudioTranslate = translateCodevalancheStudio,
): CodevalancheStudioFailureText {
  const parsed = splitCodevalancheStudioFailureText(text)
  if (!parsed.head) {
    const fallback = translate("studio.failure.actionFailed")
    const sentence = localizeCodevalancheFailure(text, localizeCodevalancheFailure(formatCodevalancheAgentUserFacingError(text), fallback, translate), translate)
    return { sentence, code: null, detail: sentence === text ? null : joinCodevalancheFailureDetail(text) }
  }
  const key = STUDIO_FAILURE_CODE_KEYS[parsed.head] ?? readCodevalancheAgentFailureSentenceKey(parsed.head)
  return { sentence: key ? translate(key) : localizeCodevalancheFailure(text, translate("studio.failure.actionFailed"), translate), code: parsed.code, detail: key ? null : parsed.detail }
}

/** How the engine begins the reason of an agent whose own copy could not be made; why follows it. */
const AGENT_COPY_REFUSED = "Its own copy of the project could not be made:"

/**
 * N29: why an agent failed or did not start (`nativeError.reason`), as the owner reads it: a known cause in their
 * language, else the words the failure recorded, as the conversation shows a run's own words. A code is never shown.
 */
export function describeCodevalancheStudioAgentFailure(reason: string | null | undefined, translate: StudioTranslate = translateCodevalancheStudio): string | null {
  const text = reason?.trim()
  if (!text) return null
  if (text.startsWith(AGENT_COPY_REFUSED)) {
    const message = translate("studio.runStatus.failureWorkspacePreparation")
    const cause = readCodevalancheStudioFailureReason(text.slice(AGENT_COPY_REFUSED.length))
    return cause ? translate("studio.controls.failureWithReason", { message, reason: describeCodevalancheStudioAgentFailure(cause, translate)! }) : message
  }
  const { sentence, detail } = describeCodevalancheStudioFailureText(text, translate)
  const words = sentence === translate("studio.failure.actionFailed") ? readCodevalancheStudioFailureReason(detail) : null
  return formatCodevalancheVisibleFailureSentence(words ? formatCodevalancheAgentUserFacingError(words).replace(/\s*\([a-z][a-z0-9]*(?:_[a-z0-9]+)+\)/gu, "") : sentence,
    () => translate("studio.failure.actionFailed"))
}
