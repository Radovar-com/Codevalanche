/**
 * The "Bring your conversations along" slide's model (owner, 2026-09-06).
 *
 * The slide is a projection of the desktop import sources — Claude Code,
 * Codex, Cursor — as the import routes report them, in the same
 * evidence-then-rows shape every other slide uses. Nothing here fetches:
 * `readCodevalancheOnboardingImportEvidence` in the client actions reads the
 * two routes and hands the result in; this module decides what a row says.
 *
 * WHAT A ROW MAY CLAIM. Only what the source reported: a count it counted, a
 * path it did not find, a reason it gave. A source that is installed with
 * nothing in it is "0 conversations", not "nothing to import" — the number
 * is the source's own and the user can read it.
 *
 * THE CHATGPT EXPORT SOURCE IS NOT A ROW. It needs a file the user exports
 * from chatgpt.com, which is a Settings › Import job, not a first-launch one;
 * the slide names it in one hint line so nobody thinks it was forgotten.
 */
import type { CodevalancheStudioLocaleKey } from "@/lib/localization/codevalancheStudioLocaleKeys"
import type { ImportSourceDetection } from "../../generated/contracts/import-source/index.ts"

const CODEVALANCHE_ONBOARDING_IMPORT_FILE_SOURCE_ID = "chatgpt-export"

export type CodevalancheOnboardingImportEvidence = {
  readonly state: "unread" | "reading" | "read" | "failed"
  readonly error: string | null
  readonly sources: readonly Readonly<Pick<ImportSourceDetection,
    "sourceId" | "label" | "installed" | "available" | "unavailableReason" | "conversationCount"
  >>[]
  readonly autosyncEnabled: boolean | null
  readonly lastSyncBySource: Readonly<Record<string, string | null>>
}

export function createEmptyCodevalancheOnboardingImportEvidence(): CodevalancheOnboardingImportEvidence {
  return { state: "unread", error: null, sources: [], autosyncEnabled: null, lastSyncBySource: {} }
}

type CodevalancheOnboardingImportRowState = "importable" | "empty" | "not_installed" | "unavailable"

export type CodevalancheOnboardingImportRow = {
  readonly sourceId: string
  readonly label: string
  readonly state: CodevalancheOnboardingImportRowState
  readonly lineKey: CodevalancheStudioLocaleKey
  readonly values: Readonly<Record<string, string | number>>
  readonly conversationCount: number
  readonly canImport: boolean
  readonly lastSyncAt: string | null
}

/**
 * One row per scanned source, the ones with something to import first, then
 * the installed-but-empty ones, then the ones not found. The file-based
 * ChatGPT export is left out (see the module note).
 */
export function buildCodevalancheOnboardingImportRows(
  evidence: CodevalancheOnboardingImportEvidence,
): readonly CodevalancheOnboardingImportRow[] {
  const rank: Record<CodevalancheOnboardingImportRowState, number> = {
    importable: 0, empty: 1, unavailable: 2, not_installed: 3,
  }
  return evidence.sources
    .filter((source) => source.sourceId !== CODEVALANCHE_ONBOARDING_IMPORT_FILE_SOURCE_ID)
    .map((source): CodevalancheOnboardingImportRow => {
      const lastSyncAt = evidence.lastSyncBySource[source.sourceId] ?? null
      if (!source.installed) {
        return {
          sourceId: source.sourceId, label: source.label, state: "not_installed",
          lineKey: "studio.onboarding.import.notFound", values: {},
          conversationCount: 0, canImport: false, lastSyncAt,
        }
      }
      if (!source.available) {
        return {
          sourceId: source.sourceId, label: source.label, state: "unavailable",
          // Report #8: the import engine's reason is English; the row says it in the reader's language.
          lineKey: "studio.onboarding.import.unavailable",
          values: {},
          conversationCount: 0, canImport: false, lastSyncAt,
        }
      }
      const count = Math.max(0, Math.floor(source.conversationCount))
      return {
        sourceId: source.sourceId, label: source.label,
        state: count > 0 ? "importable" : "empty",
        lineKey: "studio.onboarding.import.count", values: { count },
        conversationCount: count, canImport: count > 0, lastSyncAt,
      }
    })
    .sort((a, b) => rank[a.state] - rank[b.state] || b.conversationCount - a.conversationCount)
}
