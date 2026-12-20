import type { CodevalancheUiLocaleTag } from "../localization/codevalancheLocaleCatalog.ts"
import {
  compareCodevalancheDesktopReleaseVersions,
  resolveCodevalancheDesktopWhatsNewState,
  type CodevalancheDesktopReleaseHistoryEntry,
  type CodevalancheDesktopWhatsNewState,
} from "./updates/codevalancheDesktopReleaseHistory.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_0_1 } from "./whats-new/v1.0.1.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_0 } from "./whats-new/v1.1.0.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_22 } from "./whats-new/v1.1.22.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_23 } from "./whats-new/v1.1.23.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_24 } from "./whats-new/v1.1.24.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_25 } from "./whats-new/v1.1.25.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_26 } from "./whats-new/v1.1.26.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_59 } from "./whats-new/v1.1.59.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_60 } from "./whats-new/v1.1.60.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_61 } from "./whats-new/v1.1.61.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_62 } from "./whats-new/v1.1.62.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_27 } from "./whats-new/v1.1.27.ts"
import { CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_1 } from "./whats-new/v1.1.1.ts"

/**
 * The "What's new" card a person sees once after an update.
 *
 * Each version that has something to say gets one notes file under
 * `lib/desktop/whats-new/`, written for the person using the app: benefit
 * first, short, no internal names. CHANGELOG.md stays the list of every
 * change; these notes are the few that matter, in every UI language.
 */
export type CodevalancheDesktopWhatsNewSection = {
  /** Bold, a few words. */
  readonly title: string
  /** One plain sentence. */
  readonly body: string
  /** Optional muted paragraph under the sentence. */
  readonly detail?: string
}

export type CodevalancheDesktopWhatsNewCopy = {
  /** The card's one bold line. */
  readonly headline: string
  /** The card's one line under it (cut with an ellipsis when long). */
  readonly summary: string
  /** Three to five sections are the aim; fewer when fewer things changed. */
  readonly sections: readonly CodevalancheDesktopWhatsNewSection[]
}

export type CodevalancheDesktopWhatsNewNotes = {
  readonly version: string
  readonly copy: { readonly en: CodevalancheDesktopWhatsNewCopy } & Partial<Record<CodevalancheUiLocaleTag, CodevalancheDesktopWhatsNewCopy>>
}

/** Every notes file, newest first. A new version adds its import here. */
export const CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES: readonly CodevalancheDesktopWhatsNewNotes[] = [
  CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_62,
  CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_61,
  CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_60,
  CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_59,
  CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_27,
  CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_26,
  CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_25,
  CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_24,
  CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_23,
  CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_22,
  CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_1,
  CODEVALANCHE_DESKTOP_WHATS_NEW_1_1_0,
  CODEVALANCHE_DESKTOP_WHATS_NEW_1_0_1,
]

export type CodevalancheDesktopWhatsNewPresentation =
  | {
      readonly kind: "card"
      readonly notes: CodevalancheDesktopWhatsNewNotes
      /** `YYYY-MM-DD` from the release history, or "" when it has none. */
      readonly releaseDate: string
      readonly nextLastSeenVersion: string
    }
  | CodevalancheDesktopWhatsNewState

/**
 * The card shows only after an update to a version that has notes. A fresh
 * install (nothing seen yet) records the version silently, as before. An
 * update to a version without notes keeps the release-history summary.
 */
export function resolveCodevalancheDesktopWhatsNewPresentation(input: {
  readonly entries: readonly CodevalancheDesktopReleaseHistoryEntry[]
  readonly currentVersion: string
  readonly lastSeenVersion: string | null
  readonly notes?: readonly CodevalancheDesktopWhatsNewNotes[]
}): CodevalancheDesktopWhatsNewPresentation {
  const state = resolveCodevalancheDesktopWhatsNewState(input)
  if (state.kind === "noop" || input.lastSeenVersion === null) return state
  const notes = (input.notes ?? CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES).find(
    (candidate) => compareCodevalancheDesktopReleaseVersions(candidate.version, state.nextLastSeenVersion) === 0,
  )
  if (!notes) return state
  const entry = input.entries.find(
    (candidate) => compareCodevalancheDesktopReleaseVersions(candidate.version, state.nextLastSeenVersion) === 0,
  )
  return {
    kind: "card",
    notes,
    releaseDate: entry?.releaseDate ?? "",
    nextLastSeenVersion: state.nextLastSeenVersion,
  }
}

/** The notes in the UI language, or in English when that language has none. */
export function selectCodevalancheDesktopWhatsNewCopy(
  notes: CodevalancheDesktopWhatsNewNotes,
  locale: CodevalancheUiLocaleTag,
): CodevalancheDesktopWhatsNewCopy {
  return notes.copy[locale] ?? notes.copy.en
}

/**
 * The corner card lives over the sidebar's bottom-left corner. With the
 * sidebar collapsed it has no place to sit and would show under the content
 * (and peek out while the sidebar slides away), so it does not render at all
 * then; it comes back, still unacknowledged, when the sidebar opens again.
 */
export function shouldRenderCodevalancheDesktopWhatsNewCard(input: {
  readonly notesOpen: boolean
  readonly sidebarCollapsed: boolean
}): boolean {
  return !input.notesOpen && !input.sidebarCollapsed
}
