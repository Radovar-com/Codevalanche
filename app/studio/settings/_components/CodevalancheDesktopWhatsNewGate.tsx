"use client"

import { useEffect, useState } from "react"

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import {
  resolveCodevalancheDesktopWhatsNewState,
  type CodevalancheDesktopReleaseHistoryEntry,
} from "@/lib/desktop/updates/codevalancheDesktopReleaseHistory.ts"
import { fetchReleaseInformation } from "@/lib/desktop/codevalancheDesktopInformation.ts"
import {
  resolveCodevalancheDesktopWhatsNewPresentation,
  selectCodevalancheDesktopWhatsNewCopy,
  shouldRenderCodevalancheDesktopWhatsNewCard,
  type CodevalancheDesktopWhatsNewNotes,
} from "@/lib/desktop/codevalancheDesktopWhatsNew.ts"
import { fetchCodevalancheDesktopWhatsNewOnline } from "@/lib/desktop/codevalancheDesktopWhatsNewOnline.ts"
import { CodevalancheDesktopWhatsNewSummary } from "./CodevalancheDesktopAboutReleaseHistory"
import { CodevalancheDesktopWhatsNewCard, CodevalancheDesktopWhatsNewDialog } from "./CodevalancheDesktopWhatsNewCard"
import { announceCodevalancheDurableRendererPreference } from "@/lib/ui/codevalancheDurableRendererPreferenceEvents.ts"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime.ts"
import {
  formatCodevalancheSettingsDate,
  translateCodevalancheSettings as settingsT,
} from "@/lib/localization/codevalancheSettingsLocalization";
import {
  readRenamedWebStorageValue,
  resolveCodevalancheWindowWebStorage,
} from "@/lib/ui/codevalancheRenamedWebStorage.ts"

const LAST_SEEN_RELEASE_STORAGE_KEY = "codevalanche.desktop.release-history.last-seen"

type VisibleRelease =
  | {
      readonly kind: "card"
      readonly notes: CodevalancheDesktopWhatsNewNotes
      readonly releaseDate: string
      readonly nextLastSeenVersion: string
    }
  | {
      readonly kind: "summary"
      readonly currentVersion: string
      readonly entry: CodevalancheDesktopReleaseHistoryEntry
      readonly nextLastSeenVersion: string
    }

export type CodevalancheDesktopWhatsNewGateProps = {
  readonly onViewHistory: () => void
  /** The left sidebar is collapsed: the corner card has nowhere to sit. */
  readonly sidebarCollapsed?: boolean
}

export function CodevalancheDesktopWhatsNewGate(input: CodevalancheDesktopWhatsNewGateProps) {
  const [visibleRelease, setVisibleRelease] = useState<VisibleRelease | null>(null)
  const [notesOpen, setNotesOpen] = useState(false)
  const [online, setOnline] = useState<CodevalancheDesktopWhatsNewNotes | null>(null)
  const { translator } = useCodevalancheLocalization()

  // codevalanche.com may carry newer wording for this version. Asked only while
  // the What's new window is open, once per version; on any failure the
  // installer's text stays and nothing is said about it.
  const onlineVersion = !notesOpen || !visibleRelease ? null
    : visibleRelease.kind === "card" ? visibleRelease.notes.version : visibleRelease.nextLastSeenVersion
  useEffect(() => {
    if (!onlineVersion) return
    const abortController = new AbortController()
    void fetchCodevalancheDesktopWhatsNewOnline(onlineVersion, abortController.signal).then((notes) => {
      if (notes && !abortController.signal.aborted) setOnline(notes)
    })
    return () => abortController.abort()
  }, [onlineVersion])

  useEffect(() => {
    const abortController = new AbortController()
    void fetchReleaseInformation(abortController.signal)
      .then(async (body) => {
        if (!body || body.invalidEntries === null) return
        // A test build has its own notes: 1.1.90.2 to 1.1.90.4 is an update too.
        const currentVersion = body.displayVersion || body.currentVersion
        const release = { entries: body.entries, currentVersion, lastSeenVersion: readLastSeenRelease() }
        const updated = release.lastSeenVersion !== null && resolveCodevalancheDesktopWhatsNewState(release).kind !== "noop"
        // The notes are large, so only an update loads them. If they do not load, the release history still shows.
        const notes = updated
          ? await import("@/lib/desktop/codevalancheDesktopWhatsNewNotes.ts")
            .then((loaded) => loaded.CODEVALANCHE_DESKTOP_WHATS_NEW_NOTES, () => [])
          : []
        if (abortController.signal.aborted) return
        const state = resolveCodevalancheDesktopWhatsNewPresentation({ ...release, notes })
        if (state.kind === "silent-bootstrap") {
          writeLastSeenRelease(state.nextLastSeenVersion)
          return
        }
        if (state.kind === "card") {
          setVisibleRelease({
            kind: "card",
            notes: state.notes,
            releaseDate: state.releaseDate,
            nextLastSeenVersion: state.nextLastSeenVersion,
          })
          return
        }
        if (state.kind === "show") {
          setVisibleRelease({
            kind: "summary",
            currentVersion,
            entry: state.currentEntry,
            nextLastSeenVersion: state.nextLastSeenVersion,
          })
        }
      })
      .catch(() => {
        // Release notes must never block the Studio. Settings About exposes the
        // explicit unavailable state when the user asks for history.
      })
    return () => abortController.abort()
  }, [])

  const acknowledge = () => {
    if (visibleRelease) writeLastSeenRelease(visibleRelease.nextLastSeenVersion)
    setNotesOpen(false)
    setVisibleRelease(null)
  }
  const viewHistory = () => {
    acknowledge()
    input.onViewHistory()
  }

  if (!visibleRelease) return null
  // Every update is announced in the corner. A window that opened by itself took the
  // keyboard half a second after the start, from under someone already writing.
  if (shouldRenderCodevalancheDesktopWhatsNewCard({ notesOpen, sidebarCollapsed: input.sidebarCollapsed === true })) {
    return (
      <CodevalancheDesktopWhatsNewCard
        version={visibleRelease.kind === "card" ? visibleRelease.notes.version : visibleRelease.currentVersion}
        copy={visibleRelease.kind === "card"
          ? selectCodevalancheDesktopWhatsNewCopy(online ?? visibleRelease.notes, translator.locale)
          : { headline: settingsT("settings.common.whatSNewInCodevalanche") }}
        onOpen={() => setNotesOpen(true)}
        onDismiss={acknowledge}
      />
    )
  }

  const notes = online ?? (visibleRelease.kind === "card" ? visibleRelease.notes : null)
  if (notes) {
    const releaseDate = visibleRelease.kind === "card" ? visibleRelease.releaseDate : visibleRelease.entry.releaseDate
    return (
      <CodevalancheDesktopWhatsNewDialog
        open={notesOpen}
        version={visibleRelease.kind === "card" ? visibleRelease.notes.version : visibleRelease.currentVersion}
        dateLabel={releaseDate ? formatCodevalancheSettingsDate(`${releaseDate}T12:00:00`, { month: "short", year: false }) : ""}
        copy={selectCodevalancheDesktopWhatsNewCopy(notes, translator.locale)}
        onAcknowledge={acknowledge}
        onViewHistory={viewHistory}
      />
    )
  }

  return visibleRelease.kind === "summary" ? (
    <Dialog open={notesOpen} onOpenChange={(open) => { if (!open) acknowledge() }}>
      <DialogContent className="max-h-[var(--cv-size-whats-new-gate-max-h)] overflow-hidden border-0 bg-transparent p-0 shadow-none sm:max-w-xl" showCloseButton={false}>
        <DialogTitle className="sr-only">{settingsT("settings.common.whatSNewInCodevalanche")}</DialogTitle>
        <CodevalancheDesktopWhatsNewSummary
          currentVersion={visibleRelease.currentVersion}
          entry={visibleRelease.entry}
          onAcknowledge={acknowledge}
          onViewHistory={viewHistory}
        />
      </DialogContent>
    </Dialog>
  ) : null
}

function readLastSeenRelease(): string | null {
  // Pre-`ea39fa1a9` this was `creator.desktop.release-history.last-seen`.
  // Without the fallback an upgraded install re-announces a release the user
  // already acknowledged — the one moment this gate exists to avoid.
  return readRenamedWebStorageValue({
    storage: resolveCodevalancheWindowWebStorage(),
    key: LAST_SEEN_RELEASE_STORAGE_KEY,
    validate: (raw) => (raw.trim().length > 0 ? raw : null),
  })
}

function writeLastSeenRelease(version: string): void {
  try {
    window.localStorage.setItem(LAST_SEEN_RELEASE_STORAGE_KEY, version)
  } catch {
    // Privacy modes may deny storage; acknowledgement still closes this mount.
  }
  // Audit UI-04: kept for the next boot. Without it every update restarted
  // into the first-run branch, which records the version and stays silent.
  announceCodevalancheDurableRendererPreference(LAST_SEEN_RELEASE_STORAGE_KEY, version)
}
