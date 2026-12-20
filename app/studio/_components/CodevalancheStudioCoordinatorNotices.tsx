"use client"
import { useState } from "react"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { CircleCheck, History, ListChecks, Plug, Search, Wrench } from "@/components/ui/icons"
import { CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT } from "./codevalancheStudioNavigationEvents.ts"
import { Banner } from "@/components/ui/banner"
import { Button } from "@/components/ui/button"
import { requestCodevalancheStudioProjectsAction } from "./codevalancheStudioProjectsSettingsModel.ts"
import { isCodevalancheStudioMissionClosed } from "./codevalancheStudioSidebarCardModel.ts"
import { dispatchCodevalancheStudioQuickAskComposer } from "./containers/useAgentChatQuickAskEvent.ts"

/** The start page's suggestions: each one only fills the box, the person sends it. */
const CODEVALANCHE_STUDIO_HUB_STARTERS = [
  { id: "recent", icon: "history", label: "studio.hub.starter.recent", prompt: "studio.hub.starter.recentPrompt" },
  { id: "review", icon: "search", label: "studio.hub.starter.review", prompt: "studio.hub.starter.reviewPrompt" },
  { id: "plan", icon: "list", label: "studio.hub.starter.plan", prompt: "studio.hub.starter.planPrompt" },
  { id: "tools", icon: "wrench", label: "studio.hub.starter.tools", prompt: "studio.hub.starter.toolsPrompt" },
] as const
const STARTER_ICONS = { history: History, search: Search, list: ListChecks, wrench: Wrench } as const

/**
 * The project's start page until its first goal: a greeting and a few ways in (Maintainer, 3 Nov 2026).
 * Nothing else (Maintainer, 11 Nov 2026, "cluttered"): no description, no Settings button, and no lines above
 * the composer; the folders are in Project settings › Folders.
 */
/**
 * The coordinator's first page shows only while its conversation is empty:
 * the first message (or a goal) replaces it with the conversation itself.
 */
export function shouldShowCoordinatorGreeting(input: { coordinatorConversation: boolean; goal: string | null | undefined; hasMessages: boolean }): boolean {
  return input.coordinatorConversation && !input.goal && !input.hasMessages
}

export function CodevalancheStudioCoordinatorEmpty() {
  const surface = useCodevalancheStudioCoordinator(), { t } = useCodevalancheStudioLocalization()
  if (!surface || surface.summary?.goal) return null
  const fill = (prompt: string) => {
    if (!dispatchCodevalancheStudioQuickAskComposer({ workspaceId: surface.workspaceId, conversationId: surface.conversationId, prompt, fillOnly: true })) {
      document.querySelector<HTMLTextAreaElement>('[data-testid="codevalanche-composer-editor-row"] textarea')?.focus()
    }
  }
  return <div data-testid="coordinator-empty" className="my-auto space-y-6 px-4 py-8 text-center text-platform-body-lg">
    <div className="space-y-2">
      <h2 className="text-2xl font-normal">{t("studio.hub.home.greeting", { project: surface.workspaceName })}</h2>
      <p className="text-[var(--cv-fg-secondary)]">{t("studio.hub.home.waysIn")}</p>
    </div>
    <div className="flex flex-wrap justify-center gap-2">
      {CODEVALANCHE_STUDIO_HUB_STARTERS.map(starter => {
        const Icon = STARTER_ICONS[starter.icon]
        return <Button key={starter.id} type="button" variant="outline" size="sm" data-testid={`hub-starter-${starter.id}`} className="rounded-full"
          onClick={() => fill(t(starter.prompt))}><Icon aria-hidden className="size-[var(--cv-icon)]" />{t(starter.label)}</Button>
      })}
    </div>
  </div>
}

/**
 * The coordinator can be turned off explicitly. A completed request, including
 * a legacy finished mark, leaves its composer ready for the next message.
 */
export function CodevalancheStudioCoordinatorFinishedBar(input: { className?: string; conversationId?: string }) {
  const surface = useCodevalancheStudioCoordinator(), { t } = useCodevalancheStudioLocalization()
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false)
  const closed = isCodevalancheStudioMissionClosed(surface?.summary)
  if (!surface || !closed || input.conversationId !== undefined && input.conversationId !== surface.conversationId) return null
  const reopen = async () => {
    if (busy) return
    setBusy(true); setFailed(false)
    try { await requestCodevalancheStudioProjectsAction(surface.workspaceId, { action: "reopen_mission" }); surface.refresh() }
    catch { setFailed(true) }
    finally { setBusy(false) }
  }
  return <div className={`${input.className ?? ""} pb-2`}>
    <Banner data-testid="coordinator-finished-bar" tone="info" icon={<CircleCheck className="size-[var(--cv-icon)]" />} actionPlacement="end"
      title={t("studio.hub.project.coordinatorClosedTitle")}
      action={<Button type="button" variant="outline" size="sm" data-testid="coordinator-finished-reopen" aria-busy={busy || undefined} onClick={() => void reopen()}>
        {t("studio.hub.project.coordinatorTurnOn")}</Button>}>
      {t(failed ? "studio.hub.project.coordinatorOnFailed" : "studio.hub.project.coordinatorClosedDetail")}
    </Banner>
  </div>
}

/**
 * No AI connected (SPEC-SINCRONIZARE S1, K7): in the coordinator's window the
 * composer's quiet notice is an amber card that says what it stops (the
 * coordinator and its agents) and opens Settings › Your AIs. The caller shows
 * it only when no model could run.
 */
export function CodevalancheStudioCoordinatorNoAi(input: { className?: string }) {
  const { t } = useCodevalancheStudioLocalization()
  return <div className={`${input.className ?? ""} pb-2`}>
    <Banner data-testid="coordinator-no-ai" tone="warning" icon={<Plug className="size-[var(--cv-icon)]" />} actionPlacement="end"
      title={t("studio.coordinator.noAi.title")}
      action={<Button type="button" variant="outline" size="sm" data-testid="coordinator-no-ai-open"
        onClick={() => window.dispatchEvent(new CustomEvent(CODEVALANCHE_STUDIO_OPEN_SETTINGS_EVENT, { detail: { section: "providers" } }))}>
        {t("studio.runStatus.openAiProviders")}</Button>}>
      {t("studio.coordinator.noAi.detail")}
    </Banner>
  </div>
}
