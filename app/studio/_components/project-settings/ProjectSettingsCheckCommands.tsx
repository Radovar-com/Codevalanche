"use client"

import { useState } from "react"
import { Button } from "@/components/ui/button"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { SETTINGS_ROW_DESCRIPTION_CLASS, SETTINGS_ROW_LABEL_CLASS } from "@/lib/ui/settings-layout-styles"
import { requestCodevalancheStudioProjectsAction, type CodevalancheProjectsCheckCommand } from "../codevalancheStudioProjectsSettingsModel.ts"
import { PROJECT_SETTINGS_ROW } from "./ProjectSettingsGeneralTab"

/**
 * n10 U1b.6: the check commands the app runs for this project (D1), each with the folder it runs in
 * and "Remove" (the engine's `remove_check`). Shown only when there is one; the
 * list after a removal is the engine's, read again through `onChanged`.
 */
export function ProjectSettingsCheckCommands(input: { workspaceId: string; checks: readonly CodevalancheProjectsCheckCommand[]; onChanged(): void }) {
  const [busy, setBusy] = useState<string | null>(null), [failed, setFailed] = useState<string | null>(null)
  if (!input.checks.length) return null
  async function remove(checkId: string) {
    if (busy) return
    setBusy(checkId); setFailed(null)
    try { await requestCodevalancheStudioProjectsAction(input.workspaceId, { action: "remove_check", checkId }); input.onChanged() }
    catch { setFailed(checkId) } finally { setBusy(null) }
  }
  return <div data-testid="project-check-commands">
    <div className={PROJECT_SETTINGS_ROW}>
      <div className="min-w-0">
        <div className={SETTINGS_ROW_LABEL_CLASS}>{t("studio.projectSettings.window.checksTitle")}</div>
        <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.window.checksHint")}</div>
      </div>
    </div>
    {input.checks.map(check => <div key={check.id} className={PROJECT_SETTINGS_ROW} data-testid="project-check-command" data-check={check.id}>
      <div className="min-w-0 space-y-1">
        <div dir="ltr" className="break-words font-mono text-platform-caption text-[var(--cv-fg)]">{check.command}</div>
        {check.kind === "setup" ? <div className={SETTINGS_ROW_DESCRIPTION_CLASS} data-testid="project-check-command-setup">{t("studio.projectSettings.window.checksSetup")}</div> : null}
        {check.cwd ? <div className={SETTINGS_ROW_DESCRIPTION_CLASS}>{t("studio.projectSettings.window.checksFolder", { folder: check.cwd })}</div> : null}
        {failed === check.id ? <p role="alert" className="text-platform-caption text-[var(--cv-danger)]">{t("studio.projectSettings.window.checksRemoveFailed")}</p> : null}
      </div>
      <Button type="button" variant="outline" size="sm" data-testid="project-check-command-remove" aria-busy={busy === check.id || undefined}
        aria-label={`${t("studio.projectSettings.window.checksRemove")}: ${check.command}`} onClick={() => void remove(check.id)}>{t("studio.projectSettings.window.checksRemove")}</Button>
    </div>)}
  </div>
}
