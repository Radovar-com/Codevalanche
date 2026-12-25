"use client"

import { useEffect, useState } from "react"

import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog"
import type { CodevalancheDesktopReleaseHistoryEntry } from "@/lib/desktop/updates/codevalancheDesktopReleaseHistory.ts"
import type { CodevalancheDesktopReleaseHistoryApiResult } from "@/lib/desktop/codevalancheDesktopReleaseHistoryApiContract.ts"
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
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest"
import {
  formatCodevalancheSettingsDate,
  translateCodevalancheSettings as settingsT,
} from "@/lib/localization/codevalancheSettingsLocalization";
import {
  readRenamedWebStorageValue,
  resolveCodevalancheWindowWebStorage,
} from "@/lib/ui/codevalancheRenamedWebStorage.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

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
  const onlineVersion = visibleRelease?.kind === "card"
    ? (notesOpen ? visibleRelease.notes.version : null)
    : visibleRelease?.kind === "summary" ? visibleRelease.nextLastSeenVersion : null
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
    void requestCodevalancheRoute(codevalancheRoutePath("/api/codevalanche-desktop/release-history"), {
      cache: "no-store",
      signal: abortController.signal,
    })
      .then(async (response) => {
        const body = await response.json().catch(() => null) as CodevalancheDesktopReleaseHistoryApiResult | null
        if (!response.ok || body?.ok !== true) return
        // A test build has its own notes: 1.1.90.2 to 1.1.90.4 is an update too.
        const currentVersion = body.displayVersion || body.currentVersion
        const state = resolveCodevalancheDesktopWhatsNewPresentation({
          entries: body.entries,
          currentVersion,
          lastSeenVersion: readLastSeenRelease(),
        })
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

  if (visibleRelease?.kind === "card") {
    const copy = selectCodevalancheDesktopWhatsNewCopy(online ?? visibleRelease.notes, translator.locale)
    return (
      <>
        {shouldRenderCodevalancheDesktopWhatsNewCard({ notesOpen, sidebarCollapsed: input.sidebarCollapsed === true }) ? (
          <CodevalancheDesktopWhatsNewCard
            version={visibleRelease.notes.version}
            copy={copy}
            onOpen={() => setNotesOpen(true)}
            onDismiss={acknowledge}
          />
        ) : null}
        <CodevalancheDesktopWhatsNewDialog
          open={notesOpen}
          version={visibleRelease.notes.version}
          dateLabel={visibleRelease.releaseDate
            ? formatCodevalancheSettingsDate(`${visibleRelease.releaseDate}T12:00:00`, { month: "short", year: false })
            : ""}
          copy={copy}
          onAcknowledge={acknowledge}
          onViewHistory={viewHistory}
        />
      </>
    )
  }

  if (visibleRelease?.kind === "summary" && online) {
    return (
      <CodevalancheDesktopWhatsNewDialog
        open
        version={visibleRelease.currentVersion}
        dateLabel={visibleRelease.entry.releaseDate
          ? formatCodevalancheSettingsDate(`${visibleRelease.entry.releaseDate}T12:00:00`, { month: "short", year: false })
          : ""}
        copy={selectCodevalancheDesktopWhatsNewCopy(online, translator.locale)}
        onAcknowledge={acknowledge}
        onViewHistory={viewHistory}
      />
    )
  }

  return (
    <Dialog open={visibleRelease !== null} onOpenChange={(open) => { if (!open) acknowledge() }}>
      <DialogContent className="max-h-[var(--cv-size-whats-new-gate-max-h)] overflow-hidden border-0 bg-transparent p-0 shadow-none sm:max-w-xl" showCloseButton={false}>
        <DialogTitle className="sr-only">{settingsT("settings.common.whatSNewInCodevalanche")}</DialogTitle>
        {visibleRelease?.kind === "summary" ? (
          <CodevalancheDesktopWhatsNewSummary
            currentVersion={visibleRelease.currentVersion}
            entry={visibleRelease.entry}
            onAcknowledge={acknowledge}
            onViewHistory={viewHistory}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  )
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
