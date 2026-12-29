import type { CodevalancheStudioLocaleKey } from "./codevalancheStudioLocaleKeys.ts"
import { CODEVALANCHE_ENGLISH_TEXTS, isCodevalancheStudioTextKey } from "./codevalancheEnglishTexts.ts"

type FailureTranslate = (key: CodevalancheStudioLocaleKey, values?: Readonly<Record<string, string | number>>) => string

const sourceEntries = Object.entries(CODEVALANCHE_ENGLISH_TEXTS)
  .filter(([key]) => isCodevalancheStudioTextKey(key)) as [CodevalancheStudioLocaleKey, unknown][]
const sourceSentences = sourceEntries
  .filter((entry): entry is [CodevalancheStudioLocaleKey, string] => typeof entry[1] === "string" && /\s/u.test(entry[1]))
const sourceKeys = new Map(sourceSentences.map(([key, sentence]) => [sentence, key]))
// A server's refusals in its own (English) words, said in the reader's words.
const serverReasonKeys = new Map<string, CodevalancheStudioLocaleKey>([
  ["Preview runtime is not applicable because this workspace has no supported Next.js or Vite dev server.", "studio.failure.previewUnsupported"],
  ["Preview runtime is not applicable because this workspace has no supported web dev server.", "studio.failure.previewUnsupported"],
  ["Preview session is stale; the dev server or browser proxy is no longer running.", "studio.failure.previewStopped"],
  ["This request was made for a different workspace.", "studio.failure.otherProject"],
  // `agent_copy_scope_refused` (codevalanche-projects git.rs, http.rs): the Git and Files
  // routes keep only the sentence, so the sentence is what arrives here.
  ["This action belongs to the project folder, not to the agent's copy.", "studio.failure.agentCopyReadOnly"],
  ["Files in the agent's copy are read-only here.", "studio.failure.agentCopyReadOnly"],
  // `conversation_not_found` (codevalanche-conversations, native_composition/missions_agent_selection.rs):
  // the code rides in `errorCode`; callers pass the sentence.
  ["Conversation not found.", "studio.failure.conversationGone"],
  ["The delegated conversation is not available.", "studio.failure.conversationGone"],
])
// Exact service codes from the proxy and native routes. Request handlers and
// text-only readers must give the same remedy, without showing server details.
const serverCodeKeys = new Map<string, CodevalancheStudioLocaleKey>([
  ["invalid_task_suggestion", "studio.failure.taskSuggestion"],
  ["window_close_failed", "studio.failure.windowClose"],
  ["conversation_not_found", "studio.failure.conversationGone"],
  // A project folder on the network (codevalanche-projects registry.rs).
  ["network_folder_unsupported", "studio.failure.networkFolder"],
  // A project's folder that is another one now, or that cannot be linked to it (registry/moved.rs).
  ["folder_replaced", "studio.failure.folderReplaced"],
  ["folder_of_other_project", "studio.failure.folderOfOtherProject"],
  ["folder_busy", "studio.failure.folderBusy"],
  ["folder_turns_unavailable", "studio.shell.openFolderFailed"],
  ["native_route_unavailable", "studio.failure.serviceUnavailable"],
  ["request_body_too_large", "studio.failure.requestTooLarge"],
  ["session_changed", "studio.failure.sessionChanged"],
  ["native_session_changed", "studio.failure.sessionChanged"],
  ["native_request_timeout", "studio.failure.appBusy"],
  // The missions engine (scheduled tasks, the Coordinator's delegations) is not started yet.
  ["missions_unavailable", "studio.failure.missionsNotReady"],
  // The phone and web remote bridge: the desktop's session or engine does not answer.
  ["desktop_session_unavailable", "studio.failure.desktopUnreachable"],
  ["upstream_unreachable", "studio.failure.desktopUnreachable"],
  // A route this version does not serve (bridge or automations domain).
  ["route_not_found", "studio.failure.actionUnsupported"],
  // Faults the person cannot act on beyond trying again or reopening the app.
  ["internal_error", "studio.failure.actionFailed"],
  ["command_id_invalid", "studio.failure.actionFailed"],
  ["companion_run_start_run_id_missing", "studio.failure.actionFailed"],
  ["watch_request_invalid", "studio.failure.actionFailed"],
  // An offline profile export found a deletion record newer than its copy; reopening reconciles it.
  ["archive_deletions_stale", "studio.failure.actionFailed"],
  // A replacement, or its undo, whose files do not read back as they were written.
  ["verification_failed", "studio.failure.actionFailed"],
  // A project's pass that stopped unexpectedly (`codevalanche-missions` engine/passes.rs); the next pass tries again.
  ["missions_pass_panicked", "studio.failure.actionFailed"],
])

export function readCodevalancheServiceFailureKey(code: unknown): CodevalancheStudioLocaleKey | undefined {
  return typeof code === "string" ? serverCodeKeys.get(code) : undefined
}

const serverCodeKey = (text: string) => text.split(/\r?\n/u).map((line) => serverCodeKeys.get(line.trim())).find(Boolean)
type CopyPattern = { expression: RegExp; names: string[] }
type CopyVocabulary = { fingerprint: string; literals: Set<string>; patterns: CopyPattern[] }
const vocabularies = new WeakMap<FailureTranslate, CopyVocabulary>()
const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")

function copyVocabulary(translate: FailureTranslate): CopyVocabulary {
  const fingerprint = translate("studio.failure.actionFailed")
  const cached = vocabularies.get(translate)
  if (cached?.fingerprint === fingerprint) return cached
  const templates = new Set<string>()
  for (const [key, source] of sourceEntries) {
    // A one-word UI label or a provider name cannot explain an error or its remedy.
    if (typeof source === "string" && !/\s/u.test(source)) continue
    templates.add(translate(key))
    if (typeof source === "object" && source !== null) {
      // Cover the locale's actual plural wording, including zero/dual/few.
      // Only numeric text becomes a count slot; no prose is generalized.
      for (const count of [0, 1, 2, 3, 5, 11, 21, 100, 101]) {
        const rendered = translate(key, { count })
        templates.add(rendered)
        templates.add(rendered.replace(/\p{N}[\p{N}.,٬٫]*/gu, "{count}"))
      }
    }
  }
  const literals = new Set<string>()
  const patterns: CopyPattern[] = []
  for (const template of templates) {
    const slots = [...template.matchAll(/\{([a-zA-Z][a-zA-Z0-9]*)\}/gu)]
    if (slots.length === 0) { literals.add(template); continue }
    const fixed = template.replace(/\{[a-zA-Z][a-zA-Z0-9]*\}/gu, "")
    const letters = fixed.match(/\p{L}/gu)?.length ?? 0
    const compactScript = /\p{Script=Han}|\p{Script=Hiragana}|\p{Script=Katakana}|\p{Script=Hangul}/u.test(fixed)
    if (letters < (compactScript ? 2 : 3)) continue
    let pattern = "^", end = 0
    for (const slot of slots) {
      pattern += escapePattern(template.slice(end, slot.index)) + "([\\s\\S]+?)"
      end = slot.index! + slot[0].length
    }
    pattern += escapePattern(template.slice(end)) + "$"
    patterns.push({ expression: new RegExp(pattern, "u"), names: slots.map((slot) => slot[1]!) })
  }
  const vocabulary = { fingerprint, literals, patterns }
  vocabularies.set(translate, vocabulary)
  return vocabulary
}

function isOwnedLocalizedCopy(text: string, translate: FailureTranslate, depth = 0): boolean {
  if (depth > 3 || !text) return false
  const vocabulary = copyVocabulary(translate)
  if (vocabulary.literals.has(text)) return true
  const retry = ` ${translate("studio.failure.retryHint")}`
  if (text.endsWith(retry) && isOwnedLocalizedCopy(text.slice(0, -retry.length), translate, depth + 1)) return true
  return vocabulary.patterns.some(({ expression, names }) => {
    const match = expression.exec(text)
    if (!match) return false
    return names.every((name, index) => {
      const value = match[index + 1]!
      // Sentence-bearing slots must themselves be owned copy. In particular,
      // a translated "Reason: {reason}" may not launder English or a code.
      if (/^(?:reason|error|detail|message|action|value|code)$/iu.test(name)) return isOwnedLocalizedCopy(value, translate, depth + 1)
        || (name === "reason" && readsSourceLanguage(translate) && isServerReasonText(value)) // in English a server's words are the reader's words
      if (/^(?:count|index|percent)$/iu.test(name)) return /^[\p{N}.,٬٫\s%+−-]+$/u.test(value)
      return isDataSlotValue(value)
    })
  })
}

// One line of words (not a bare code), as `readCodevalancheStudioFailureReason` keeps it.
const isServerReasonText = (value: string) => value.length <= 240 && !/[\r\n]/u.test(value) && /\s/u.test(value) && !/^[\w.:/-]+$/u.test(value)

// User-authored names, paths and provider/model names are data: short, one line,
// a few words at most. Longer text in a data slot is a sentence, not a name.
const isDataSlotValue = (value: string) => value.length <= 64 && !/[\r\n]/u.test(value) && (value.match(/\s+/gu)?.length ?? 0) <= 3

// English source sentences with data slots ("A project named {name} already
// exists.") are said again in the reader's language with the same data.
const sourcePatterns = sourceEntries.flatMap(([key, source]): { key: CodevalancheStudioLocaleKey; expression: RegExp; names: string[] }[] => {
  if (typeof source !== "string") return []
  const slots = [...source.matchAll(/\{([a-zA-Z][a-zA-Z0-9]*)\}/gu)]
  if (slots.length === 0 || slots.some((slot) => /^(?:reason|error|detail|message|action|value|code|count|index|percent)$/iu.test(slot[1]!))) return []
  if ((source.replace(/\{[a-zA-Z][a-zA-Z0-9]*\}/gu, "").match(/\p{L}/gu)?.length ?? 0) < 12) return []
  let pattern = "^", end = 0
  for (const slot of slots) {
    pattern += escapePattern(source.slice(end, slot.index)) + "([\\s\\S]+?)"
    end = slot.index! + slot[0].length
  }
  return [{ key, expression: new RegExp(`${pattern}${escapePattern(source.slice(end))}$`, "u"), names: slots.map((slot) => slot[1]!) }]
})

function translateSourceSentence(text: string, translate: FailureTranslate): string | null {
  for (const { key, expression, names } of sourcePatterns) {
    const match = expression.exec(text)
    if (!match || !names.every((_, index) => isDataSlotValue(match[index + 1]!))) continue
    return translate(key, Object.fromEntries(names.map((name, index) => [name, match[index + 1]!])))
  }
  return null
}

// Projects sends code and kind, conversations sends errorCode. Match the exact
// fields before reading prose, which can include a user-supplied filename.
const fileCodeKeys = new Map<string, CodevalancheStudioLocaleKey>([
  ["protected_workspace_path", "studio.failure.filePath"],
  ["workspace_file_not_found", "studio.failure.fileMissing"],
  ["workspace_file_exists", "studio.failure.fileExists"],
  ["workspace_file_conflict", "studio.failure.fileChanged"],
  ["workspace_file_not_utf8", "studio.failure.fileNotText"],
])

function structuredFailureKey(cause: unknown, files?: boolean): CodevalancheStudioLocaleKey | undefined {
  if (!cause || typeof cause !== "object") return
  const { code, errorCode, kind } = cause as { code?: unknown; errorCode?: unknown; kind?: unknown }
  for (const value of [code, errorCode]) {
    if (typeof value !== "string") continue
    const known = readCodevalancheServiceFailureKey(value)
    if (known) return known
    if (!files) continue
    const fileKey = fileCodeKeys.get(value)
    if (fileKey) return fileKey
    if (value === "workspace_file_unsupported") {
      if (kind === "too_large") return "studio.failure.fileLarge"
      if (kind === "binary" || kind === "not_utf8") return "studio.failure.fileNotText"
    }
  }
}

function failureText(cause: unknown): string {
  if (typeof cause === "string") return cause.trim()
  if (!cause || typeof cause !== "object") return ""
  const record = cause as { code?: unknown; error?: unknown; message?: unknown; kind?: unknown }
  return [record.code, record.error, record.message, record.kind].filter((part) => typeof part === "string").join("\n").trim()
}

/**
 * Technical text is inspected only to select copy; it is never interpolated,
 * except a short name in a known source sentence (`translateSourceSentence`).
 * File-specific classes (permission, missing, binary, ...) apply only to callers
 * that act on files (`files: true`): elsewhere "EACCES" or "binary" names a port
 * or a program, not a file the person can fix.
 */
export function localizeCodevalancheFailure(cause: unknown, fallback: string, translate: FailureTranslate, options?: { readonly files?: boolean }): string {
  const structured = structuredFailureKey(cause, options?.files)
  if (structured) return translate(structured)
  const text = failureText(cause)
  const known = sourceKeys.get(text) ?? serverReasonKeys.get(text) ?? serverCodeKey(text)
  if (known) return translate(known)
  if (!text.includes("\n") && isOwnedLocalizedCopy(text, translate)) return text
  const sourceSentence = text.includes("\n") ? null : translateSourceSentence(text, translate)
  if (sourceSentence) return sourceSentence
  let key: CodevalancheStudioLocaleKey | undefined
  if (options?.files) {
    if (/protected_workspace_path|protected_path|unsafe_path|path_escape|invalid_(?:workspace_)?path|absolute_path_blocked|path.*outside.*(?:project|workspace)/iu.test(text)) key = "studio.failure.filePath"
    else if (/\b(?:EACCES|EPERM)\b|permission denied|access denied|read.only|file_access_denied/iu.test(text)) key = "studio.failure.fileAccess"
    else if (/\bENOENT\b|file_not_found|directory_not_found|file does not exist|no such file/iu.test(text)) key = "studio.failure.fileMissing"
    else if (/\bEEXIST\b|file_already_exists|file_exists|file already exists|target path already exists/iu.test(text)) key = "studio.failure.fileExists"
    else if (/file_too_large|\btoo_large\b|file is too large|file too large|is too large for the code editor/iu.test(text)) key = "studio.failure.fileLarge"
    else if (/invalid_unicode_content|invalid_utf8|workspace_file_not_utf8|\bnot_utf8\b|\bbinary\b|not valid UTF-8|not a text file|unsupported.*encoding/iu.test(text)) key = "studio.failure.fileNotText"
    else if (/file_changed|file_conflict|stale_file|content_hash_mismatch/iu.test(text)) key = "studio.failure.fileChanged"
  }
  if (key) return translate(key)
  if (/(?:codex|claude|gemini)_cli_(?:process|spawn|stream|run)_failed/iu.test(text)) key = "studio.failure.agentStopped"
  else if (/failed to fetch|network(?:error| error)|\bECONN(?:REFUSED|RESET)\b|request timed out|fetch failed/iu.test(text)) key = "studio.failure.connection"
  if (key) return translate(key)
  // Already localized product copy can arrive as text from older callers. Only
  // a sentence actually present in this locale is trusted, never arbitrary prose.
  return fallback
}

const readsSourceLanguage = (translate: FailureTranslate) => (["studio.failure.actionFailed", "studio.failure.retryHint", "studio.controls.failureWithReason"] as const)
  .every((key) => translate(key) === CODEVALANCHE_ENGLISH_TEXTS[key])

/**
 * A server's refusal reason for the sentence's "Reason:" slot: a known sentence
 * in the reader's language; in English the server's own (already English) words;
 * otherwise null, so the sentence stands alone. Never a retry hint: a refusal
 * (another window owns the run, the name is taken) does not go away on retry.
 */
export function localizeCodevalancheFailureReason(reason: string | null | undefined, translate: FailureTranslate): string | null {
  if (!reason) return null
  return localizeCodevalancheFailure(reason, "", translate) || (readsSourceLanguage(translate) ? reason : null)
}
