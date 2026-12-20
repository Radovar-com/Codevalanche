"use client"

import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { canSaveDiagnosticExport, codevalancheExportLogsFailureKey, exportCodevalancheLogs } from "@/lib/desktop/exportLogs/codevalancheExportLogsClient"
import { translateCodevalancheSettings as settingsT } from "@/lib/localization/codevalancheSettingsLocalization"
import { SETTINGS_CARD_CLASS, SETTINGS_GROUP_TITLE_CLASS } from "@/lib/ui/settings-layout-styles"

import { useCodevalancheDesktopSettingsSectionActive } from "../codevalancheDesktopSettingsSectionActivity"

const statusMessages = {
  saved: "settings.diagnosticExport.saved", cancelled: "settings.diagnosticExport.cancelled",
} as const
type Status = keyof typeof statusMessages | ReturnType<typeof codevalancheExportLogsFailureKey>
type ExportState = { phase: "idle" | "running" } | { phase: "finished"; status: Status }

/**
 * The one "Export logs" action: collect the redacted logs, write one zip to a
 * location the person picks. Nothing is sent anywhere.
 */
export function CodevalancheExportLogsSection() {
  const active = useCodevalancheDesktopSettingsSectionActive()
  const [state, setState] = useState<ExportState>({ phase: "idle" })
  const pending = useRef<AbortController | null>(null)
  const busy = state.phase === "running"
  const status = state.phase === "finished" ? state.status : null

  useEffect(() => {
    if (!active) setState({ phase: "idle" })
    return () => {
      pending.current?.abort()
      pending.current = null
    }
  }, [active])

  async function run() {
    if (!active || pending.current) return
    const operation = new AbortController()
    pending.current = operation
    setState({ phase: "running" })
    const result = await exportCodevalancheLogs(settingsT("settings.exportLogs.title"), { signal: operation.signal })
    if (pending.current !== operation) return
    pending.current = null
    const status = result.ok ? (result.cancelled ? "cancelled" : "saved") : codevalancheExportLogsFailureKey(result.stage, result.code)
    setState({ phase: "finished", status })
  }

  if (!active || !canSaveDiagnosticExport()) return null
  return (
    <section className="space-y-3" aria-label={settingsT("settings.exportLogs.title")} data-testid="codevalanche-export-logs" aria-busy={busy}>
      <h3 className={SETTINGS_GROUP_TITLE_CLASS}>{settingsT("settings.exportLogs.title")}</h3>
      <div className={SETTINGS_CARD_CLASS}>
        <div className="flex flex-wrap items-center justify-between gap-4 p-4">
          <p className="text-sm text-[var(--cv-fg-secondary)]">{settingsT("settings.diagnosticPack.description")}</p>
          <Button type="button" variant="outline" disabled={busy} onClick={() => void run()}>{settingsT("settings.exportLogs.title")}</Button>
        </div>
      </div>
      {busy ? <p role="status" className="text-sm">{settingsT("settings.diagnosticPack.creating")}</p> : null}
      {status ? <p role={status === "saved" || status === "cancelled" ? "status" : "alert"} className="text-sm" aria-live="polite">{settingsT(status === "saved" || status === "cancelled" ? statusMessages[status] : status)}</p> : null}
    </section>
  )
}
