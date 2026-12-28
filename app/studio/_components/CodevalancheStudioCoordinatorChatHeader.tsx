"use client"
import { useEffect, useRef, useState, type ReactNode } from "react"
import { useRouter } from "next/navigation"
import { Ellipsis as MoreHorizontal, Pencil, Settings  } from "@/components/ui/icons"
import { Button } from "../../../components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../../../components/ui/dropdown-menu"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "../../../components/ui/dialog"
import { Input } from "../../../components/ui/input"
import { fetchWorkspaceConversationList, mutateConversation } from "./codevalancheStudioConversationData.ts"
import { ProviderIcon } from "./ProviderIcon"
import { isCodevalancheProviderDriverId } from "../../../lib/ai/providerIdentity.ts"
import { useCodevalancheStudioLocalization } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { useCodevalancheStudioCoordinator } from "./codevalancheStudioCoordinatorContext.tsx"
import { isCodevalancheStudioMissionClosed } from "./codevalancheStudioSidebarCardModel.ts"
import { useCodevalancheStudioMissionClose } from "./CodevalancheStudioMissionClose"
import { CodevalancheStudioProjectKindMenu } from "./CodevalancheStudioProjectTools"
import { CodevalancheStudioTeamHeaderCounts } from "./CodevalancheStudioTeamHeaderCounts"
import { CodevalancheStudioDecisionsHeaderSlot } from "./CodevalancheStudioDecisionsPopover"
import { CodevalancheStudioCoordinatorAwayLine } from "./CodevalancheStudioCoordinatorAwayLine"

type GoalRename =
  | { phase: "closed" | "loadFailed" }
  | { phase: "loading"; workspaceId: string; conversationId: string }
  | { phase: "editing" | "saving" | "saveFailed"; title: string }

/** The existing chat-header slot; the composer and ordinary transcript are unchanged. */
export function CodevalancheStudioCoordinatorChatHeader(input: { fallback: ReactNode; banners?: ReactNode }) {
  const surface = useCodevalancheStudioCoordinator(), { t } = useCodevalancheStudioLocalization(), router = useRouter()
  const [goalRename, setGoalRename] = useState<GoalRename>({ phase: "closed" })
  const current = useRef(surface); current.current = surface
  // K4 (Maintainer, 13 Nov 2026): the sidebar's Coordinator card is gone while this pane is on screen, so its
  // one lifecycle command (Close mission / Reopen) lives in this menu instead.
  const missionClose = useCodevalancheStudioMissionClose({ workspaceId: surface?.workspaceId ?? "", title: surface?.workspaceName ?? "",
    closed: isCodevalancheStudioMissionClosed(surface?.summary ?? undefined), onClosed: () => { current.current?.refresh?.(); router.refresh() } })
  const workspaceId = surface?.workspaceId, conversationId = surface?.conversationId
  useEffect(() => { setGoalRename({ phase: "closed" }) }, [workspaceId, conversationId])
  useEffect(() => {
    if (goalRename.phase !== "loading") return
    const { workspaceId, conversationId } = goalRename
    const controller = new AbortController()
    const finish = (next: GoalRename) => {
      if (!controller.signal.aborted) setGoalRename(previous => previous === goalRename ? next : previous)
    }
    void fetchWorkspaceConversationList({ workspaceId, signal: controller.signal }).then(rows => {
      const conversation = rows.find(row => row.id === conversationId && row.workspaceId === workspaceId)
      finish(conversation ? { phase: "editing", title: conversation.title } : { phase: "loadFailed" })
    }).catch(() => finish({ phase: "loadFailed" }))
    return () => controller.abort()
  }, [goalRename])
  function loadRenameTitle() {
    if (workspaceId && conversationId) setGoalRename({ phase: "loading", workspaceId, conversationId })
  }
  async function rename() {
    if (goalRename.phase !== "editing" || !workspaceId || !conversationId) return
    const title = goalRename.title.trim()
    if (!title) return
    const saving = { phase: "saving", title: goalRename.title } as const
    setGoalRename(saving)
    try {
      await mutateConversation({ workspaceId, conversationId, body: { title } })
      setGoalRename(previous => previous === saving ? { phase: "closed" } : previous)
      router.refresh()
    } catch {
      setGoalRename(previous => previous === saving ? { phase: "saveFailed", title: saving.title } : previous)
    }
  }
  if (!surface) return input.fallback
  const renameError = goalRename.phase === "loadFailed" ? t("studio.conversations.loadFailed")
    : goalRename.phase === "saveFailed" ? t("studio.conversation.renameFailed") : null
  const summary = surface.summary
  const driver = surface.composerModel?.providerId ?? summary?.providerId
  const provider = isCodevalancheProviderDriverId(driver) ? driver : null
  return <><header data-testid="coordinator-chat-header" className="min-w-0 shrink-0">
    <div data-testid="coordinator-chat-header-row" className="cv-coordinator-header box-border flex h-10 min-h-10 min-w-0 items-center gap-2 border-b border-[var(--cv-border-subtle)] px-4">
      {provider ? <ProviderIcon provider={provider} className="size-4 shrink-0" /> : null}
      <h1 className="min-w-0 truncate text-platform-label font-medium">{t("studio.coordinator.title")} · <bdi>{surface.workspaceName}</bdi></h1>
      <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={t("studio.coordinator.moreActions")}><MoreHorizontal className="size-4" /></Button></DropdownMenuTrigger>
        <DropdownMenuContent align="end" presentation="compact">
          <DropdownMenuItem onSelect={loadRenameTitle}><Pencil aria-hidden className="h-4 w-4" />{t("studio.coordinator.sidebar.renameGoal")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={() => surface.onSettings("general")}><Settings aria-hidden className="h-4 w-4" />{t("studio.coordinator.settings")}</DropdownMenuItem>
          {summary ? missionClose.item : null}
        </DropdownMenuContent></DropdownMenu>
      <CodevalancheStudioProjectKindMenu workspaceId={surface.workspaceId} />
      <div className="ms-auto flex min-w-0 items-center gap-1"><CodevalancheStudioTeamHeaderCounts /><CodevalancheStudioDecisionsHeaderSlot workspaceId={surface.workspaceId} /></div>
    </div>
    {/* §5b.7: what changed while the owner was away, under the header so it reads in the first seconds. */}
    <CodevalancheStudioCoordinatorAwayLine />
    {surface.error ? <p role="status" className="mt-2 px-4 text-platform-caption text-[var(--cv-danger)]">{t("studio.coordinator.unavailable")}</p> : null}
    {input.banners ? <div className="px-4">{input.banners}</div> : null}
  </header>
  {missionClose.dialog}
  <Dialog open={goalRename.phase !== "closed"} onOpenChange={open => { if (!open && goalRename.phase !== "saving") setGoalRename({ phase: "closed" }) }}>
    <DialogContent closeLabel={t("studio.core.close")} className="sm:max-w-md">
      <DialogHeader><DialogTitle>{t("studio.remaining.renameConversation")}</DialogTitle><DialogDescription>{t("studio.remaining.giveThisConversationAClearNameForTheCurrentWorkspace")}</DialogDescription></DialogHeader>
      {(goalRename.phase === "editing" || goalRename.phase === "saving") ? <Input autoFocus maxLength={120} aria-label={t("studio.remaining.renameConversation")} value={goalRename.title} readOnly={goalRename.phase === "saving"} onChange={event => { if (goalRename.phase === "editing") setGoalRename({ phase: "editing", title: event.target.value }) }} onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); void rename() } }} /> : null}
      {renameError ? <p role="alert" className="text-sm text-[var(--cv-danger)]">{renameError}</p> : null}
      <DialogFooter>
        <Button variant="secondary" onClick={() => setGoalRename({ phase: "closed" })}>{t("studio.core.cancel")}</Button>
        {goalRename.phase === "loadFailed" ? <Button onClick={loadRenameTitle}>{t("studio.core.tryAgain")}</Button> : null}
        {goalRename.phase === "editing" && goalRename.title.trim() ? <Button onClick={() => void rename()}>{t("studio.core.save")}</Button> : null}
        {goalRename.phase === "saveFailed" ? <Button onClick={() => setGoalRename({ phase: "editing", title: goalRename.title })}>{t("studio.core.tryAgain")}</Button> : null}
      </DialogFooter>
    </DialogContent>
  </Dialog></>
}
