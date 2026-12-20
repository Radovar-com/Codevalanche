"use client"
import { CHAT_META_CLASS } from "../../../lib/ui/conversation-styles"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { buildCodevalancheStudioCoordinatorWorkedLine, formatCodevalancheMissionDuration } from "./codevalancheStudioCoordinatorWorkedLineModel.ts"

/**
 * Plan in chat 5.4: the last line of the Coordinator's conversation once no agent works or waits and the
 * Coordinator itself has stopped writing. Words only (Maintainer, 8 Dec 2026): nothing to click, no arrow, no box.
 */
export function CodevalancheStudioCoordinatorWorkedLine({ running }: { running: boolean }) {
  const surface = useCodevalancheStudioCoordinator(), { t } = useCodevalancheStudioLocalization()
  const line = running ? null : buildCodevalancheStudioCoordinatorWorkedLine(surface?.overview?.missionResult)
  if (!line) return null
  return <p data-testid="coordinator-worked-line" className={CHAT_META_CLASS}>
    {line.durationMs === null ? t("studio.planInChat.missionAgents", { count: line.agents })
      : t("studio.planInChat.missionWorkedFor", { duration: formatCodevalancheMissionDuration(line.durationMs), count: line.agents })}
  </p>
}
