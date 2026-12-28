"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { BusyIndicator } from "@/components/ui/screen-states"
import { FolderOpen, RefreshCw } from "@/components/ui/icons"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { SegmentedProgress, type SegmentedProgressTone } from "@/components/ui/progress"
import { showToast } from "@/components/ui/toast"
import { startVisibleCompletionScheduledBrowserPoll } from "@/lib/ui/browserTimer"
import { revealCodevalancheStudioPath } from "@/app/studio/_components/codevalancheStudioFileExternalActions"
import {
  CODEVALANCHE_LOW_DISK_CHECK_MS,
  openCodevalancheStorageDialog,
  readCodevalancheDiskSpace,
  readCodevalancheLowDiskDismissal,
  readCodevalancheStorage,
  shouldShowCodevalancheLowDiskWarning,
  subscribeCodevalancheStorageDialog,
  writeCodevalancheLowDiskDismissal,
  type CodevalancheStorageCategory,
  type CodevalancheStorageCategoryId,
  type CodevalancheStorageReport,
} from "@/lib/desktop/storage/codevalancheStorageClient"
import { formatCodevalancheBytes } from "@/lib/localization/codevalancheDisplayFormat"
import {
  formatCodevalancheSettingsRelativeTime,
  translateCodevalancheSettings as settingsT,
} from "@/lib/localization/codevalancheSettingsLocalization"

/** Claude's colours: blue, orange, teal, grey; the fifth only when it has bytes. */
const TONE: Record<CodevalancheStorageCategoryId, SegmentedProgressTone> = {
  conversations: "info",
  sessions: "warning",
  runtime: "success",
  caches: "neutral",
  other: "accent",
}

const bytes = (value: number) => formatCodevalancheBytes(value, { base: 1000, smallFractionDigits: 1 })

function categoryTitle(id: CodevalancheStorageCategoryId): string {
  return settingsT(`settings.storage.category.${id}.title` as Parameters<typeof settingsT>[0])
}

function categoryDescription(category: CodevalancheStorageCategory): string {
  if (category.id === "sessions" && category.worktrees) {
    return settingsT("settings.storage.category.sessions.withWorktrees", { count: category.worktrees })
  }
  return settingsT(`settings.storage.category.${category.id}.description` as Parameters<typeof settingsT>[0])
}

/**
 * Settings > Storage, opened from Settings or from the low-disk warning.
 * Read only, like Claude's: the space each kind of data takes, the largest
 * folders of each, "Open folder" and "Refresh". Deleting stays with Disk
 * cleanup and with the person.
 */
export function CodevalancheStorageDialog(input: {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  /** Tests pass a reader; the app reads the shell's route. */
  readonly read?: typeof readCodevalancheStorage
}) {
  const read = input.read ?? readCodevalancheStorage
  const [measurement, setMeasurement] = useState<{
    phase: "idle" | "measuring" | "failed"
    report: CodevalancheStorageReport | null
  }>({ phase: "idle", report: null })
  const latestRead = useRef(0)
  const [revealFailed, setRevealFailed] = useState(false)
  const { phase, report } = measurement
  const loading = phase === "measuring"

  const load = useCallback(async (refresh: boolean) => {
    const request = ++latestRead.current
    setMeasurement(current => ({ ...current, phase: "measuring" }))
    const next = await read({ refresh }).catch(() => null)
    if (request !== latestRead.current) return
    setMeasurement(current => next && !("kind" in next)
      ? { phase: "idle", report: next }
      : { ...current, phase: "failed" })
  }, [read])

  useEffect(() => {
    if (!input.open) return
    void load(false)
    return () => { latestRead.current++ }
  }, [input.open, load])

  async function openFolder() {
    if (!report?.profilePath) return
    const outcome = await revealCodevalancheStudioPath(report.profilePath, report.profilePath)
    setRevealFailed(outcome.status !== "opened" && outcome.status !== "copied")
  }

  const shown = report?.categories.filter((category) => category.id !== "other" || category.bytes > 0) ?? []
  return (
    <Dialog open={input.open} onOpenChange={input.onOpenChange}>
      <DialogContent closeLabel={settingsT("common.close")} className="sm:max-w-[var(--cv-size-dialog-standard)]" data-testid="codevalanche-storage-dialog">
        <DialogHeader>
          <DialogTitle>{settingsT("settings.storage.title")}</DialogTitle>
          <DialogDescription>{settingsT("settings.storage.description")}</DialogDescription>
        </DialogHeader>

        {!report && loading ? (
          <BusyIndicator showLabel label={settingsT("settings.storage.measuring")} className="flex py-6 text-[var(--cv-fg-secondary)]" />
        ) : null}
        {phase === "failed" ? (
          <p className={report ? "text-sm text-[var(--cv-fg-secondary)]" : "py-6 text-[var(--cv-fg-secondary)]"} role="status">{settingsT("settings.storage.failed")}</p>
        ) : null}

        {report ? (
          <div className="grid max-h-[60vh] min-w-0 gap-4 overflow-y-auto" data-testid="codevalanche-storage-report">
            <div className="grid gap-3">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="font-medium text-[var(--cv-fg)]">{settingsT("settings.storage.used")}</div>
                  <p className="text-sm text-[var(--cv-fg-secondary)]" role="status">
                    {loading
                      ? settingsT("settings.storage.measuring")
                      : settingsT("settings.storage.checked", { time: formatCodevalancheSettingsRelativeTime(report.checkedAtMs) })}
                  </p>
                  {report.disk ? (
                    <p className="text-sm text-[var(--cv-fg-secondary)]" data-testid="codevalanche-storage-free">
                      {settingsT(report.disk.low ? "settings.storage.freeLow" : "settings.storage.free", { free: bytes(report.disk.freeBytes) })}
                    </p>
                  ) : null}
                </div>
                <div className="shrink-0 font-semibold tabular-nums text-[var(--cv-fg)]" data-testid="codevalanche-storage-total">{bytes(report.totalBytes)}</div>
              </div>
              <SegmentedProgress
                label={settingsT("settings.storage.used")}
                total={report.totalBytes}
                totalLabel={settingsT("settings.storage.total")}
                segments={shown.map((category) => ({ id: category.id, label: categoryTitle(category.id), count: category.bytes, tone: TONE[category.id] }))}
                formatCount={bytes}
              />
              {report.partial ? <p className="text-sm text-[var(--cv-fg-secondary)]">{settingsT("settings.storage.partial")}</p> : null}
            </div>

            {shown.map((category) => (
              <section key={category.id} className="grid gap-1 border-t border-[var(--cv-border-subtle)] pt-3" aria-label={categoryTitle(category.id)} data-testid={`codevalanche-storage-${category.id}`}>
                <div className="flex items-start justify-between gap-4">
                  <div className="min-w-0">
                    <div className="font-medium text-[var(--cv-fg)]">{categoryTitle(category.id)}</div>
                    <p className="text-sm text-[var(--cv-fg-secondary)]">{categoryDescription(category)}</p>
                  </div>
                  <div className="shrink-0 tabular-nums text-[var(--cv-fg)]">{bytes(category.bytes)}</div>
                </div>
                {category.items.length > 0 ? (
                  <ul className="grid gap-1 ps-3 text-sm text-[var(--cv-fg-secondary)]">
                    {category.items.slice(0, 3).map((item) => (
                      <li key={item.name} className="flex min-w-0 justify-between gap-4">
                        <span className="truncate">{item.name}</span>
                        <span className="shrink-0 tabular-nums">{bytes(item.bytes)}</span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </section>
            ))}
            {revealFailed ? <p className="text-sm text-[var(--cv-fg-secondary)]" role="status">{settingsT("settings.storage.openFailed")}</p> : null}
          </div>
        ) : null}

        <DialogFooter>
          {report?.profilePath ? (
            <Button type="button" variant="ghost" onClick={() => void openFolder()}>
              <FolderOpen aria-hidden="true" />
              {settingsT("settings.storage.openFolder")}
            </Button>
          ) : null}
          <Button type="button" variant="outline" onClick={() => { if (!loading) void load(true) }} aria-busy={loading} data-testid="codevalanche-storage-refresh">
            {loading ? <BusyIndicator decorative /> : <RefreshCw aria-hidden="true" />}
            {settingsT("settings.storage.refresh")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * Mounted once in the Studio's overlays: the Storage dialog anyone can open,
 * and the "Low disk space: 9.8 GB free · Manage storage" warning. The drive is
 * checked at start and every 30 minutes; a closed warning comes back after a
 * day, or at once when the free space halves again.
 */
export function CodevalancheStorageHost(input: {
  readonly readDisk?: typeof readCodevalancheDiskSpace
  readonly now?: () => number
} = {}) {
  const [open, setOpen] = useState(false)
  const shownFor = useRef<number | null>(null)
  const readDisk = input.readDisk ?? readCodevalancheDiskSpace
  const now = input.now ?? Date.now

  useEffect(() => subscribeCodevalancheStorageDialog(() => setOpen(true)), [])

  useEffect(() => {
    let live = true
    async function check() {
      const disk = await readDisk()
      if (!live || !disk || "kind" in disk) return
      if (!shouldShowCodevalancheLowDiskWarning(disk, readCodevalancheLowDiskDismissal(), now())) return
      // Once per measurement: a check that finds the same drive says nothing new.
      if (shownFor.current !== null && shownFor.current <= disk.freeBytes) return
      shownFor.current = disk.freeBytes
      writeCodevalancheLowDiskDismissal({ atMs: now(), freeBytes: disk.freeBytes })
      showToast({
        kind: "notice",
        message: settingsT("settings.storage.lowDisk", { free: bytes(disk.freeBytes) }),
        action: { label: settingsT("settings.storage.manage"), onClick: openCodevalancheStorageDialog },
        durationMs: 30_000,
      })
    }
    // Ș3: the drive is measured while the window is in front; hidden, the
    // check waits and runs once on return.
    const stopPolling = startVisibleCompletionScheduledBrowserPoll(check, CODEVALANCHE_LOW_DISK_CHECK_MS)
    return () => {
      live = false
      stopPolling()
    }
  }, [readDisk, now])

  return <CodevalancheStorageDialog open={open} onOpenChange={setOpen} />
}
