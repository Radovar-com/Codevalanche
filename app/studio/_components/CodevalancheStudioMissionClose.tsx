"use client"

import { useEffect, useState } from "react"
import { CircleStop, RotateCcw } from "@/components/ui/icons"
import { showToast } from "@/components/ui/toast"
import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { translateCodevalancheStudio as t } from "@/lib/localization/codevalancheStudioLocalization"
import { requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel.ts"
import { describeCodevalancheMissionCloseFailure } from "./codevalancheStudioMissionCloseModel.ts"

/**
 * Close mission (owner, 9 Nov 2026: "I can't remove a mission"; then "one mission per project, it can be closed, and
 * reopened"). Close asks first, stops every agent and moves the mission to Closed; nothing is deleted. On a closed
 * mission the same place offers Reopen, which makes it active again (writing a message in it does too).
 * The menu item and its confirmation; the item goes in the mission card's menu.
 */
export function useCodevalancheStudioMissionClose(input: { workspaceId: string; title: string; closed: boolean; onClosed(): void }) {
  const [confirmation, setConfirmation] = useState<{
    workspaceId: string
    phase: "confirming" | "closing" | "failed"
    failure?: string
  } | null>(null)
  const phase = confirmation?.workspaceId === input.workspaceId ? confirmation.phase : undefined
  const pending = phase === "closing"
  useEffect(() => {
    // A close or reopen observed elsewhere ends the previous confirmation.
    setConfirmation(null)
  }, [input.closed, input.workspaceId])

  async function close() {
    if (!phase || pending || input.closed) return
    const operation = { workspaceId: input.workspaceId, phase: "closing" } as const
    setConfirmation(operation)
    try {
      await requestCodevalancheStudioProjectsAction(operation.workspaceId, { action: "archive" })
      setConfirmation(current => current === operation ? null : current)
      input.onClosed()
    } catch (error) {
      // The mission stays open; confirming again retries once its work has stopped.
      setConfirmation(current => current === operation ? { ...operation, phase: "failed", failure: describeCodevalancheMissionCloseFailure(error) } : current)
    }
  }
  async function reopen() {
    try {
      await requestCodevalancheStudioProjectsAction(input.workspaceId, { action: "reopen_mission" })
      input.onClosed()
    } catch {
      showToast({ kind: "error", message: t("studio.hub.project.coordinatorOnFailed") })
    }
  }
  if (input.closed) return { item: <DropdownMenuItem data-testid="mission-reopen" onSelect={() => void reopen()}>
    <RotateCcw className="size-[var(--cv-icon)]" />{t("studio.projects.settings.configure")}
  </DropdownMenuItem>, dialog: null }
  const item = <DropdownMenuItem data-testid="mission-close" onSelect={() => setConfirmation({ workspaceId: input.workspaceId, phase: "confirming" })}>
    <CircleStop className="size-[var(--cv-icon)]" />{t("studio.hub.project.coordinatorOffMenu")}
  </DropdownMenuItem>
  const dialog = <ConfirmDialog open={phase !== undefined} onOpenChange={value => { if (!value && !pending) setConfirmation(null) }} testId="mission-close-confirm"
    title={t("studio.hub.project.coordinatorOffTitle")} objectName={input.title}
    description={t("studio.hub.project.coordinatorOffDetail")}
    confirmLabel={t("studio.hub.project.coordinatorOffConfirm")}
    pendingLabel={t("studio.hub.project.coordinatorOffPending")}
    isPending={pending} error={phase === "failed" ? confirmation?.failure ?? t("studio.hub.project.coordinatorOffFailed") : null} onConfirm={() => void close()} />
  return { item, dialog }
}
