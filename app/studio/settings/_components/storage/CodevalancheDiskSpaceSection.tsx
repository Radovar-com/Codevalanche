"use client"

import { useCallback, useEffect, useState } from "react"

import { Button } from "@/components/ui/button"
import { Trash2 } from "@/components/ui/icons"
import {
  clearCodevalancheDiskSpaceRow,
  readCodevalancheDiskSpace,
  type CodevalancheDiskSpaceReport,
  type CodevalancheDiskSpaceRow,
  type CodevalancheDiskSpaceRowId,
} from "@/lib/desktop/storage/codevalancheDiskSpaceClient"
import { formatCodevalancheBytes } from "@/lib/localization/codevalancheDisplayFormat"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"

const bytes = (value: number) => formatCodevalancheBytes(value, { base: 1000, smallFractionDigits: 1 })

type Key = Parameters<typeof settingsT>[0]
const text = (row: CodevalancheDiskSpaceRowId, part: "title" | "description") => settingsT(`settings.diskSpace.${row}.${part}` as Key)

/**
 * n10 H2.5 (owner, 15 Nov 2026): Settings > App Archive > Disk space. A list,
 * no new window and no new card: old Undo snapshots, journals, working copies,
 * each with its size. "Delete" shows only when the row has something to free,
 * asks once more on the same row ("Delete for good?"), with no popup, and nothing
 * is deleted on its own.
 */
export function CodevalancheDiskSpaceSection(input: {
  readonly active?: boolean
  /** Tests pass their own; the app reads the shell's route. */
  readonly read?: typeof readCodevalancheDiskSpace
  readonly clear?: (...args: Parameters<typeof clearCodevalancheDiskSpaceRow>) =>
    Promise<Awaited<ReturnType<typeof clearCodevalancheDiskSpaceRow>> | null>
} = {}) {
  const read = input.read ?? readCodevalancheDiskSpace
  const clear = input.clear ?? clearCodevalancheDiskSpaceRow
  const [report, setReport] = useState<CodevalancheDiskSpaceReport | null>(null)
  const [armed, setArmed] = useState<CodevalancheDiskSpaceRow | null>(null)
  const [busy, setBusy] = useState<CodevalancheDiskSpaceRowId | null>(null)
  const [freed, setFreed] = useState<{ row: CodevalancheDiskSpaceRowId; bytes: number } | null>(null)
  // `kept`: the shell refused with `missions_copy_kept`, so nothing was deleted because the copies changed or are in use.
  const [failure, setFailure] = useState<{ row: CodevalancheDiskSpaceRow; kept: boolean } | null>(null)
  const failed = failure?.row ?? null

  const load = useCallback(async () => {
    const next = await read()
    if (next && !("kind" in next)) setReport(next)
  }, [read])

  useEffect(() => {
    void load()
  }, [load])

  // Leaving the storage view cancels an unanswered deletion prompt.
  useEffect(() => {
    if (input.active === false) setArmed(null)
  }, [input.active])

  async function press(row: CodevalancheDiskSpaceRow) {
    if (armed !== row) {
      setArmed(row)
      setFailure(null)
      return
    }
    setArmed(null)
    setFreed(null)
    setBusy(row.id)
    const next = await clear(row.id, undefined, row.revision)
    setBusy(null)
    if (!next || "kept" in next || "kind" in next) {
      // A delete can free part and then stop (RV5 H2 N1): the sizes are read again.
      setFailure({ row, kept: !!next && "kept" in next && next.kept })
      void load()
      return
    }
    setReport(next)
    setFreed({ row: row.id, bytes: next.cleared?.freedBytes ?? 0 })
  }

  if (!report) return null
  return (
    <section className="min-w-0 border-b border-[var(--cv-border-subtle)] px-4 py-2 last:border-b-0" aria-label={settingsT("settings.diskSpace.title")} data-testid="codevalanche-disk-space">
      <div className={SETTINGS_ROW_LABEL_CLASS}>{settingsT("settings.diskSpace.title")}</div>
      <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{settingsT("settings.diskSpace.description")}</p>
      <ul className="mt-2 grid min-w-0 gap-2">
        {report.rows.map((row) => (
          <li key={row.id} className="flex min-w-0 items-center justify-between gap-2" data-row={row.id}>
            <div className="min-w-0">
              <div className="text-platform-caption font-medium text-[var(--cv-fg)]">{text(row.id, "title")}</div>
              <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{text(row.id, "description")}</p>
              <p className={SETTINGS_ROW_DESCRIPTION_CLASS} role="status" data-testid="disk-space-size">
                <bdi>{failed?.id === row.id
                  ? failure?.kept
                    ? settingsT("settings.diskSpace.copiesKept")
                    : row.id === "worktrees" && failed !== row
                    ? [settingsT("settings.diskSpace.failed"), bytes(row.bytes)].join(" · ")
                    : settingsT("settings.diskSpace.failed")
                  : freed?.row === row.id
                    ? settingsT("settings.diskSpace.freed", { freed: bytes(freed.bytes), size: bytes(row.bytes) })
                    : row.reclaimableBytes > 0
                      ? settingsT("settings.diskSpace.sizeWithFree", { size: bytes(row.bytes), free: bytes(row.reclaimableBytes) })
                      : bytes(row.bytes)}</bdi>
              </p>
            </div>
            {(row.reclaimableBytes > 0 && !(row.id === "worktrees" && failed === row)) || busy === row.id ? (
              <Button
                type="button"
                variant={armed === row ? "destructive" : "ghost"}
                size={armed === row || busy === row.id ? "sm" : "icon-sm"}
                title={armed !== row && !busy ? settingsT("settings.diskSpace.delete") : undefined}
                aria-label={armed !== row && busy !== row.id
                  ? [settingsT("settings.diskSpace.delete"), text(row.id, "title")].join(" · ") : undefined}
                className="shrink-0"
                data-testid="disk-space-delete"
                aria-busy={busy === row.id}
                onClick={() => { if (!busy) void press(row) }}
              >
                {busy === row.id
                  ? settingsT("settings.diskSpace.deleting")
                  : armed === row ? settingsT("settings.diskSpace.confirmDelete") : <Trash2 aria-hidden />}
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  )
}
