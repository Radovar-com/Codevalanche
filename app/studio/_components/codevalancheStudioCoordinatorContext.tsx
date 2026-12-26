"use client"
import { createContext, useContext, useEffect, useRef } from "react"
import type { ProjectsCoordinatorSummary } from "../../../lib/projects/codevalancheProjectsCoordinatorSummary.ts"
import type { ProjectsOverviewView } from "../../../lib/projects/codevalancheProjectsView.ts"
import type { ProjectsAttentionDiscovery } from "../../../lib/projects/codevalancheProjectsAttentionView.ts"
import { getCodevalancheStudioModelBrandDriverId, type getCodevalancheStudioModelDriverId } from "./codevalancheStudioModelPickerGroups.ts"

export type CodevalancheStudioCoordinatorSurface = {
  workspaceId: string; workspaceName: string; conversationId: string
  /** The mission's folder ("Working in …"); null when it has none (a Codevalanche-owned workspace). */
  workspaceRootDir?: string | null
  summary: ProjectsCoordinatorSummary | null; overview: ProjectsOverviewView | null; discovery: ProjectsAttentionDiscovery | null
  refresh(): void
  /** False when there was nothing to open. */
  openThread(conversationId: string, requestEventRef?: string): boolean | void
  modelPickerRequest: { conversationId: string; id: number } | null
  requestModelPicker(conversationId: string): void; modelPickerOpened(id: number): void
  composerModel?: { providerId: string | null; label: string } | null
  setComposerModel?(model: { providerId: string | null; label: string } | null): void
  onSettings(tab: "general" | "memory" | "usage"): void
  onOpenFile(path: string): void; onViewChanges?(): void; error?: boolean; loading?: boolean
  /** The last update failed: `overview` is the one read at this time. */
  staleSinceMs?: number | null
}
export const CodevalancheStudioCoordinatorContext = createContext<CodevalancheStudioCoordinatorSurface | null>(null)
export const useCodevalancheStudioCoordinator = () => useContext(CodevalancheStudioCoordinatorContext)

export function useCodevalancheStudioCoordinatorModelPicker(input: { workspaceId: string; conversationId: string;
  model?: (Parameters<typeof getCodevalancheStudioModelDriverId>[0] & { label: string }) | null
  onOpen(): void }) {
  const surface = useCodevalancheStudioCoordinator(), request = surface?.modelPickerRequest
  const onOpen = useRef(input.onOpen), opened = useRef(surface?.modelPickerOpened)
  onOpen.current = input.onOpen; opened.current = surface?.modelPickerOpened
  const providerId = input.model ? getCodevalancheStudioModelBrandDriverId(input.model) : null, label = input.model?.label ?? ""
  useEffect(() => {
    if (surface?.workspaceId === input.workspaceId && surface.conversationId === input.conversationId && input.model !== undefined) {
      surface.setComposerModel?.(label ? { providerId, label } : null)
    }
  }, [surface?.setComposerModel, surface?.workspaceId, surface?.conversationId, input.workspaceId, input.conversationId, providerId, label, input.model === undefined])
  // Changing the model only opens the picker: the agent's composer is the owner's, never pre-filled.
  useEffect(() => {
    if (surface?.workspaceId !== input.workspaceId || request?.conversationId !== input.conversationId) return
    onOpen.current(); opened.current?.(request.id)
  }, [surface?.workspaceId, input.workspaceId, input.conversationId, request?.conversationId, request?.id])
}
