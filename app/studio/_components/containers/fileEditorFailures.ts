// How the file editor words a failure, and the tab it shows after one is closed.

import { translateCodevalancheStudio as studioT, type CodevalancheStudioDisplayMessage } from "../../../../lib/localization/codevalancheStudioLocalization.ts"
import { localizeCodevalancheFailure } from "../../../../lib/localization/codevalancheLocalizedFailure.ts"
import { joinCodevalancheFailureDetail, toCodevalancheFailureNotice } from "../../../../lib/agent/codevalancheUserFacingFailure.ts"
import { CodevalancheStudioFileActionError, presentCodevalancheStudioFileActionError } from "@/app/studio/_components/CodevalancheStudioCodeWorkspace.helpers"

export function presentFileEditorFailure(cause: unknown, fallback: string): CodevalancheStudioDisplayMessage {
  const sentence = localizeCodevalancheFailure(cause, fallback, studioT, { files: true })
  return toCodevalancheFailureNotice({ sentence, code: null, detail: fileEditorFailureDetail(cause, sentence) })
}

/** The technical text behind a failure, for the notice's Details; never the sentence itself. */
function fileEditorFailureDetail(cause: unknown, sentence: string): string | null {
  const diagnostic: string[] = []
  let current = cause
  for (let depth = 0; current && depth < 4; depth++) {
    if (typeof current === "string") { diagnostic.push(current); break }
    if (typeof current !== "object") break
    const record = current as { code?: unknown; error?: unknown; message?: unknown; cause?: unknown }
    for (const value of [record.code, record.error, record.message]) {
      if (typeof value === "string" && value !== sentence) diagnostic.push(value)
    }
    current = record.cause
  }
  return joinCodevalancheFailureDetail(...diagnostic)
}

/** The tabs left without `path`, and the one shown in its place: the next one, or the one before it. */
export function tabsAfterClosing(tabs: readonly string[], path: string) {
  const index = tabs.indexOf(path)
  const remaining = tabs.filter(tabPath => tabPath !== path)
  return { remaining, neighbour: index < 0 ? remaining[0] ?? null : remaining[index] ?? remaining[index - 1] ?? null }
}

type FailedFileStep = ConstructorParameters<typeof CodevalancheStudioFileActionError>[0]

/** A file action failure keeps its CV-FILE code (the sentence) and carries the raw failure as `cause` for Details. */
export function fileActionError(action: FailedFileStep, failure?: unknown, status?: number): CodevalancheStudioFileActionError {
  const error = new CodevalancheStudioFileActionError(action, failure, status)
  if (failure !== undefined) error.cause = failure
  return error
}

export function presentFileActionFailure(action: FailedFileStep, failure: unknown): CodevalancheStudioDisplayMessage {
  const sentence = presentCodevalancheStudioFileActionError(action, failure)
  return toCodevalancheFailureNotice({ sentence, code: null, detail: fileEditorFailureDetail(failure, sentence) })
}
