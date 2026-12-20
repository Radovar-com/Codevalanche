"use client"

import { ConfirmDialog } from "@/components/ui/confirm-dialog"
import { translateCodevalancheSettings as t, translateCodevalancheSettingsMessage as message, type CodevalancheSettingsMessage } from "@/lib/localization/codevalancheSettingsLocalization"
import type { AiConnectionsAction } from "./aiConnectionsUiContracts"

/** Actions that take something away; their confirm button is red. */
const DESTRUCTIVE: ReadonlySet<string> = new Set(["delete", "detach", "clear-key"])

/** `{name}` in a confirmation is the account's name as the page shows it. */
function named(value: CodevalancheSettingsMessage, name: string): CodevalancheSettingsMessage {
  return { ...value, values: { name, ...value.values } } as CodevalancheSettingsMessage
}

/**
 * Every confirmation on Your AIs goes through the library's ConfirmDialog
 * (owner, 8 Nov 2026: Delete and Remove key always ask first). It precedes a
 * secret editor, so a secret is never retained in dialog state. A title that
 * already names the account ("Delete Codex?") does not repeat the name below it.
 */
export function AiConnectionActionConfirmation({ action, objectName, onConfirm, onClose, fallback }: {
  action: AiConnectionsAction | null
  objectName: string
  onConfirm: () => void
  onClose: () => void
  fallback: () => HTMLElement | null
}) {
  const confirmation = action?.confirmation
  const titleNamesIt = Boolean(confirmation && message(named(confirmation.title, "\u0000")).includes("\u0000"))
  return <ConfirmDialog open={Boolean(confirmation)} onOpenChange={open => { if (!open) onClose() }}
    title={confirmation ? message(named(confirmation.title, objectName)) : ""}
    objectName={confirmation && !titleNamesIt ? objectName : undefined}
    description={confirmation ? message(named(confirmation.body, objectName)) : undefined}
    confirmLabel={action ? message(action.label) : t("settings.aiConnections.confirm")}
    cancelLabel={t("settings.aiConnections.cancel")}
    destructive={Boolean(action && DESTRUCTIVE.has(action.id))}
    isPending={false} onConfirm={onConfirm} returnFocusFallback={fallback} testId="ai-connection-confirmation" />
}
