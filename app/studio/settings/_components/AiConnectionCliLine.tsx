"use client"

import { useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { translateCodevalancheSettings as t } from "@/lib/localization/codevalancheSettingsLocalization"
import { AI_CONNECTION_CONTROL_CLASS, AI_CONNECTION_COPY_CLASS } from "./aiConnectionsPresentation"
import { describeAiConnectionCliLine, describeAiConnectionCliUpdateCommand, describeAiConnectionCliUpdateOrigin, describeAiConnectionsCliUpdate } from "./aiConnectionCliLineModel"
import { readAiConnectionsCliOperation, runAiConnectionsCliOperation, subscribeAiConnectionsCliOperations, type AiConnectionsRuntimeCli } from "./AiConnectionsRuntimeSetup"
import { isCodevalancheDesktopCliUpdateActionDisabled, runCodevalancheDesktopCodexRuntimePackInstall } from "./codevalancheDesktopCliMaintenanceActions"

type Bridge = { codevalancheDesktop?: { cliUpdates?: { getState?: unknown } } }

/**
 * Your AIs round 2 (owner, 9 Nov 2026, #7): under the connection's name, one
 * quiet line: a dot, "<CLI> version <n> · Up to date / Update available ·
 * Updates automatically". When Codevalanche can update it, "Update now" uses
 * the same update owner as the "AI apps on this PC" row, so both show the same
 * progress and never start two updates.
 */
export function AiConnectionCliLine({ cli, automaticCliUpdates, onChanged, fetchImpl }: {
  cli: AiConnectionsRuntimeCli | null | undefined
  automaticCliUpdates: boolean
  onChanged: () => void | Promise<void>
  fetchImpl?: typeof fetch
}) {
  const [, rerender] = useState(0)
  useEffect(() => subscribeAiConnectionsCliOperations(() => rerender(value => value + 1)), [])
  const line = describeAiConnectionCliLine(cli, { automaticCliUpdates })
  if (!cli || !line) return null
  const operation = readAiConnectionsCliOperation(cli.cliId)
  const busy = operation?.phase === "pending", restart = operation?.phase === "restart"
  const { update, pack } = describeAiConnectionsCliUpdate(cli)
  const updateOrigin = describeAiConnectionCliUpdateOrigin(cli, update)
  const updateCommand = describeAiConnectionCliUpdateCommand(cli)
  const tracked = typeof (globalThis as Bridge).codevalancheDesktop?.cliUpdates?.getState === "function"
  const canUpdate = !busy && !restart && update && pack && !isCodevalancheDesktopCliUpdateActionDisabled(undefined, tracked, cli.updateRoute.kind)
  const status = busy ? t("settings.aiConnections.operationPending") : restart ? t("settings.cli.updateStagedRestartCodevalancheToUseTheBundled")
    : operation?.phase === "failed" && operation.kind === "pack" ? t("settings.aiConnections.operationFailed") : null
  const text = [t("settings.aiConnections.versionValue", { name: line.name, version: line.version }),
    line.freshness === "up_to_date" ? t("settings.aiConnections.cliUpToDate") : line.freshness === "update_available" ? t("settings.aiConnections.state.update_available") : null,
    line.automatic ? t("settings.aiConnections.cliUpdatesAutomatically") : null,
    updateOrigin ? t(updateOrigin) : null].filter(Boolean).join(" · ")
  const changed = async () => { try { await onChanged() } catch { /* The line keeps its last reading. */ } }
  return <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1" data-testid="ai-connection-cli-line" data-cli-id={cli.cliId} data-freshness={line.freshness ?? "unknown"}>
    <span className={AI_CONNECTION_COPY_CLASS + " inline-flex min-w-0 items-center gap-2"}>
      <span aria-hidden className={"inline-block h-2 w-2 shrink-0 rounded-cv-pill " + (line.freshness === "update_available" ? "bg-[var(--cv-warning)]" : line.freshness === "up_to_date" ? "bg-[var(--cv-success)]" : "bg-[var(--cv-fg-muted)]")} />
      <span className="min-w-0">{text}</span>
    </span>
    {status ? <span role="status" className={AI_CONNECTION_COPY_CLASS}>{status}</span> : null}
    {updateCommand ? <span className={AI_CONNECTION_COPY_CLASS + " basis-full select-text break-all"} data-testid="ai-connection-cli-update-command">
      {t("settings.aiConnections.cliUpdateCommand", { command: updateCommand })}</span> : null}
    {canUpdate ? <Button variant="outline" className={AI_CONNECTION_CONTROL_CLASS} data-testid="ai-connection-cli-update"
      onClick={() => void runAiConnectionsCliOperation(cli.cliId, "pack", 0,
        () => runCodevalancheDesktopCodexRuntimePackInstall(fetchImpl, cli.recommendation?.source === "manifest" ? "manifest" : undefined),
        { changed, recover: async () => undefined })}>{t("settings.aiConnections.cliUpdateNow")}</Button> : null}
  </div>
}
