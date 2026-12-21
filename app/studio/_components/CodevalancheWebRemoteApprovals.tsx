"use client"

import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/components/ui/dialog"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import type { WebRemotePending, WebRemoteOwnerCommand } from "@/lib/desktop/codevalancheDesktopWebRemoteContracts"
import type { WebRemoteTranslate } from "../settings/_components/CodevalancheDesktopWebRemoteView"
import remoteDefaults from "@/lib/desktop/codevalancheFeatureFlagDefaults.json"
import { useCodevalancheWebRemoteStatus, mutateCodevalancheWebRemote } from "./useCodevalancheWebRemoteStatus"
import { CodevalancheWebRemoteMatchingCode } from "./CodevalancheWebRemoteMatchingCode"

export function CodevalancheWebRemoteApprovalView(input: {
  pending: WebRemotePending | null; busy: boolean; error: string | null; t: WebRemoteTranslate
  onCommand: (command: WebRemoteOwnerCommand) => void
}) {
  const pending = input.pending
  if (!pending) return null
  const deny = () => { if (!input.busy) input.onCommand({ action: "deny", requestId: pending.requestId }) }
  return <Dialog open onOpenChange={open => { if (!open) deny() }}>
    <DialogContent closeLabel={input.t("webRemote.deny")} showCloseButton={!input.busy} onEscapeKeyDown={event => { if (input.busy) event.preventDefault() }}>
      <DialogHeader>
        <DialogTitle>{input.t("webRemote.newBrowser")}</DialogTitle>
        <DialogDescription>{input.t("webRemote.matchingHelp")}</DialogDescription>
      </DialogHeader>
      <p className="font-medium">{pending.browser} · {pending.os}</p>
      <p className="text-sm text-[var(--cv-fg-muted)]">{input.t("webRemote.locationUnknown")}</p>
      <CodevalancheWebRemoteMatchingCode code={pending.code} t={input.t} />
      <p className="text-sm text-[var(--cv-fg-muted)]">{input.t("webRemote.pcApprovalHelp")}</p>
      {input.error ? <p role="alert">{input.t("webRemote.unavailable")}</p> : null}
      <DialogFooter>
        {input.busy ? <p role="status">{input.t("webRemote.working")}</p> : <>
          <Button type="button" variant="secondary" onClick={deny}>{input.t("webRemote.deny")}</Button>
          <Button type="button" onClick={() => input.onCommand({ action: "approve", requestId: pending.requestId, code: pending.code })}>{input.t("webRemote.approve")}</Button>
        </>}
      </DialogFooter>
    </DialogContent>
  </Dialog>
}
export function CodevalancheWebRemoteApprovals() {
  const enabled = remoteDefaults.webRemote === true
  const status = useCodevalancheWebRemoteStatus(enabled, "approvals")
  const { translator } = useCodevalancheLocalization()
  if (!enabled || !status.state?.enabled || !status.state.available || status.error) return null
  return <CodevalancheWebRemoteApprovalView pending={status.state?.pending[0] ?? null} busy={status.busy} error={status.error}
    t={translator.t} onCommand={command => { void mutateCodevalancheWebRemote(command) }} />
}
