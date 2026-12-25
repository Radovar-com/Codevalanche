"use client"

import { useState } from "react"
import { ErrorState } from "@/components/ui/screen-states"
import { useCodevalancheStudioLocalization } from "@/lib/localization/codevalancheStudioLocalization"
import { CodevalancheStudioProjectsMemory } from "./CodevalancheStudioProjectsMemory.tsx"
import { CodevalancheStudioProjectUsageContents } from "./CodevalancheStudioProjectSettingsUsage"

/** The project panel's Context: the memory and the usage of Project settings, the same components. */
export function CodevalancheStudioProjectContext(input: { workspaceId: string; conversationId: string }) {
  const { t } = useCodevalancheStudioLocalization()
  const [access, setAccess] = useState<"open" | "refused">("open")
  if (access === "refused") return <ErrorState presentation="panel" message={t("studio.coordinator.unavailable")} retryLabel={t("studio.core.tryAgain")} onRetry={() => setAccess("open")} />
  return <div data-testid="project-panel-context" className="min-h-0 flex-1 space-y-6 overflow-y-auto overscroll-contain px-4 py-3 [scrollbar-gutter:stable]">
    <section aria-labelledby="project-context-memory"><h3 id="project-context-memory" className="pb-2 text-platform-body font-semibold">{t("studio.projectSettings.window.tabMemory")}</h3>
      <CodevalancheStudioProjectsMemory workspaceId={input.workspaceId} conversationId={input.conversationId} enabled onAuthorizationFailure={() => setAccess("refused")} /></section>
    <section aria-labelledby="project-context-usage"><h3 id="project-context-usage" className="pb-2 text-platform-body font-semibold">{t("studio.projectSettings.window.tabUsage")}</h3>
      <CodevalancheStudioProjectUsageContents workspaceId={input.workspaceId} onAuthorizationFailure={() => setAccess("refused")} showPlanLimits={false} /></section>
  </div>
}
