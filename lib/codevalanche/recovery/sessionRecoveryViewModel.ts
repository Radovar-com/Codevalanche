/**
 * What the recovery surfaces render: the one-line crash notice and the save
 * indicator. Kept out of the components so the wording can be tested.
 *
 * ui-1141 (9 Nov 2026): the wide recovery view (headline, operation groups,
 * changed files, three actions) went with the large panel it fed; the notice
 * below replaced it.
 */
import { isCodevalancheDesktopLocalAiDiskFullError } from "../../desktop/local-models/index.ts"
import type {
  CodevalancheSessionAutosaveStatus,
} from "./sessionAutosaveCoordinator.ts"
import type { CodevalancheSessionRecoveryState } from "./sessionRecoveryStateMachine.ts"
import type { CodevalancheStudioMessage } from "../../localization/codevalancheStudioLocalization.ts"
import { getCodevalancheTimePresentation } from "../../localization/codevalancheLocalePresentationRef.ts"
import { formatCodevalancheTime } from "../../localization/codevalancheTimeFormat.ts"

type CodevalancheRecoveryTone = "neutral" | "info" | "warning" | "danger" | "success"

/**
 * The one-line notice the Studio shows in the conversation (ui-1141, 9 Nov
 * 2026). Only a run really cut by a crash is offered, and only Continue and
 * Dismiss: the large panel with Review changes and an orange End run opened on
 * every start over runs that had long finished. `messageKey` is a Studio
 * localization key; the surface translates it.
 */
type CodevalancheSessionRecoveryNoticeMessage =
  | "studio.session.recovery.interrupted"
  | "studio.session.recovery.resuming"
  | "studio.session.recovery.resumed"
  | "studio.session.recovery.resumeUncertain"
  | "studio.session.recovery.resumeFailed"
  | "studio.session.recovery.unreadable"

export type CodevalancheSessionRecoveryNotice =
  | { readonly visible: false }
  | {
      readonly visible: true
      readonly tone: "info" | "success" | "warning" | "danger"
      readonly messageKey: CodevalancheSessionRecoveryNoticeMessage
      readonly canContinue: boolean
      readonly busy: boolean
    }

export function buildCodevalancheSessionRecoveryNotice(state: CodevalancheSessionRecoveryState): CodevalancheSessionRecoveryNotice {
  const shown = (
    tone: "info" | "success" | "warning" | "danger",
    messageKey: CodevalancheSessionRecoveryNoticeMessage,
  ): CodevalancheSessionRecoveryNotice => ({
    visible: true,
    tone,
    messageKey,
    canContinue: state.availableActions.includes("continue_safely"),
    busy: state.phase === "resuming",
  })
  switch (state.phase) {
    case "interrupted":
      return shown("info", "studio.session.recovery.interrupted")
    case "resuming":
      return shown("info", "studio.session.recovery.resuming")
    case "resumed":
      return shown("success", "studio.session.recovery.resumed")
    case "resume_uncertain":
      return shown("warning", "studio.session.recovery.resumeUncertain")
    case "resume_failed":
      return shown("danger", "studio.session.recovery.resumeFailed")
    case "unrecoverable":
      return shown("warning", "studio.session.recovery.unreadable")
    default:
      // Nothing to recover, not known yet, a run still going (its own
      // conversation shows it), or dismissed.
      return { visible: false }
  }
}

/**
 * The save indicator (ui-1141, 9 Nov 2026): every word is a Studio message the
 * surface translates. The raw error and the other writer's id never reach the
 * screen; a known cause (a full disk, a lost connection) gets its own sentence
 * and anything else a plain one.
 */
export type CodevalancheSessionSaveIndicatorView = {
  readonly tone: CodevalancheRecoveryTone
  readonly label: CodevalancheStudioMessage | null
  readonly detail: readonly CodevalancheStudioMessage[]
  readonly showsRetry: boolean
}

const SILENT: CodevalancheSessionSaveIndicatorView = { tone: "neutral", label: null, detail: [], showsRetry: false }

export function buildCodevalancheSessionSaveIndicatorView(input: {
  status: CodevalancheSessionAutosaveStatus
}): CodevalancheSessionSaveIndicatorView {
  const { status } = input
  switch (status.state) {
    case "save_failed":
      return {
        tone: "danger",
        label: { key: "studio.session.save.notSaved" },
        // The last successful save is still shown, because "not saved" alone
        // leaves the user unsure whether anything at all survived.
        detail: [failureCause(status.lastError), lastSave(status.lastSavedAt)],
        showsRetry: true,
      }
    case "conflict":
      // The other writer is named by an internal id; it is never shown.
      return { tone: "warning", label: { key: "studio.session.save.openElsewhere" }, detail: [], showsRetry: false }
    default:
      // Healthy autosave is silent (owner decision 2026-08-26): a passive
      // "Unsaved changes"/"Saved just now" ticker reads as a warning where
      // none exists.
      return SILENT
  }
}

function failureCause(raw: string | null): CodevalancheStudioMessage {
  const error = raw ?? ""
  if (isCodevalancheDesktopLocalAiDiskFullError(error)) return { key: "studio.session.save.diskFull" }
  if (/fetch failed|failed to fetch|network|\bE(?:CONNRESET|CONNREFUSED|NOTFOUND|AI_AGAIN|TIMEDOUT|HOSTUNREACH|NETUNREACH)\b/i.test(error)) {
    return { key: "studio.session.save.connection" }
  }
  return { key: "studio.session.save.failed" }
}

function lastSave(savedAt: string | null): CodevalancheStudioMessage {
  const savedMs = savedAt ? Date.parse(savedAt) : Number.NaN
  if (!Number.isFinite(savedMs)) return { key: "studio.session.save.nothingSaved" }
  // The clock follows the Language and time setting like every other timestamp.
  return { key: "studio.session.save.lastSaved", values: { time: formatCodevalancheTime(new Date(savedMs), getCodevalancheTimePresentation()) } }
}
