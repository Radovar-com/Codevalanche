"use client"

import { useCodevalancheSession } from "@/lib/codevalanche/session/useCodevalancheSession.ts"
import { notificationSessionScope } from "@/lib/desktop/notifications/notificationStateRead"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS, useCodevalancheRunningWork } from "./useCodevalancheRunningWork"

export function CodevalancheAccountWorkNotice() {
  const { authorized } = useCodevalancheSession()
  return authorized ? <CurrentAccountWorkNotice /> : null
}

function CurrentAccountWorkNotice() {
  const { t } = useCodevalancheStudioLocalization()
  const scope = notificationSessionScope()
  const work = useCodevalancheRunningWork({
    enabled: scope !== null,
    pollMs: CODEVALANCHE_RUNNING_WORK_NOTICE_POLL_MS,
  })
  if (!scope || work.sessionScope !== scope || !work.loaded || work.error || !work.items.length) return null
  return (
    <span role="status" className="mt-2 block whitespace-normal text-platform-caption text-[var(--cv-warning)]">
      {t("studio.account.activeWork")}
    </span>
  )
}
