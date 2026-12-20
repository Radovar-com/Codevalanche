"use client"

import { useEffect, useState } from "react"
import { useCodevalancheLocalization } from "@/lib/localization/codevalancheLocalizationRuntime"
import { formatCodevalancheSettingsRelativeTime } from "@/lib/localization/codevalancheSettingsLocalization"
import { useCodevalanchePhoneCompanionEnabled } from "../../_components/useCodevalanchePhoneCompanionFeature"
import { useCodevalancheWebRemoteStatus, mutateCodevalancheWebRemote } from "../../_components/useCodevalancheWebRemoteStatus"
import type { WebRemoteInvitation, WebRemoteOwnerCommand } from "@/lib/desktop/codevalancheDesktopWebRemoteContracts"
import { CodevalancheDesktopWebRemoteView } from "./CodevalancheDesktopWebRemoteView"

export function CodevalancheDesktopWebRemoteSection() {
  const enabled = useCodevalanchePhoneCompanionEnabled()
  const status = useCodevalancheWebRemoteStatus(enabled)
  const { translator } = useCodevalancheLocalization()
  const [invitation, setInvitation] = useState<WebRemoteInvitation | null>(null)
  useEffect(() => {
    if (!invitation) return
    const timer = setTimeout(() => setInvitation(null), Math.max(0, invitation.expiresAt - Date.now()))
    // The status hook's own five-second read shows the matching code once the browser types it;
    // a faster poll here broke the Studio rule that I/O never polls more often than every five seconds.
    return () => { clearTimeout(timer) }
  }, [invitation])
  useEffect(() => { if (status.state?.enabled === false) setInvitation(null) }, [status.state?.enabled])
  const reached = (status.state?.matching.length ?? 0) + (status.state?.pending.length ?? 0) > 0
  useEffect(() => { if (reached) setInvitation(null) }, [reached])
  if (!enabled) return null
  const command = async (input: WebRemoteOwnerCommand) => {
    const result = await mutateCodevalancheWebRemote(input)
    if (result.ok && result.invitation) setInvitation(result.invitation)
  }
  return <CodevalancheDesktopWebRemoteView snapshot={status.state} busy={status.busy} error={status.error}
    t={translator.t} onCommand={input => { void command(input) }} formatTime={formatCodevalancheSettingsRelativeTime} invitation={invitation} />
}
