"use client"

import type { HTMLAttributes, KeyboardEvent, ReactElement, ReactNode } from "react"
import { Plus, Star } from "@/components/ui/icons"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"
import { PLATFORM_FOCUS_RING_INSET_CLASS } from "@/lib/ui/interaction-styles"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import { formatCodevalancheStudioNumber, translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import { formatCodevalancheStudioProjectLocation } from "./codevalancheStudioProjectLocation.ts"
import { CodevalancheStudioProjectIcon } from "./CodevalancheStudioProjectIcon"
import { CodevalancheStudioSidebarDropIndicator } from "./CodevalancheStudioSidebarDropIndicator"
import { CODEVALANCHE_STUDIO_SIDEBAR_REORDER_KEYS } from "./codevalancheStudioSidebarManualOrder.ts"
import type { CodevalancheStudioProjectTabStatus } from "./codevalancheStudioProjectTabsModel.ts"

/** One project on Home with the new bar (Maintainer, 2 Nov 2026): its name; its conversations wait inside it. */
export function CodevalancheStudioSidebarHomeProjectRow(input: {
  workspace: CodevalancheWorkspaceSummary
  status: CodevalancheStudioProjectTabStatus
  homeDirectory?: string | null
  dragging: boolean
  dropPosition: "before" | "after" | null
  pointerProps: HTMLAttributes<HTMLDivElement>
  onReorderKey: (event: KeyboardEvent<HTMLElement>) => void
  onOpen: () => void
  onContextMenu: () => void
  favorite: boolean
  onToggleFavorite: () => void
  options: ReactNode
  renderCreate: (trigger: ReactElement) => ReactNode
}) {
  const { workspace, status } = input
  return <div data-testid="sidebar-project" data-workspace-id={workspace.id} className="cv-sb-project cv-sb-home-project group/project-row relative min-w-0 select-none"
    onContextMenu={(event) => {
      if (event.defaultPrevented) return
      event.preventDefault()
      input.onContextMenu()
    }}>
    <div data-sidebar-reorder-row="" {...input.pointerProps} className={cn("cv-sb-head group/project-header", input.dragging ? "opacity-50" : "")}>
      {input.dropPosition ? <CodevalancheStudioSidebarDropIndicator position={input.dropPosition} /> : null}
      <Button variant="native" size="unstyled" type="button" data-testid="sidebar-project-open" data-sidebar-reorder-link="" className={cn("cv-sb-project-toggle", PLATFORM_FOCUS_RING_INSET_CLASS)}
        aria-keyshortcuts={CODEVALANCHE_STUDIO_SIDEBAR_REORDER_KEYS} title={`${workspace.name}\n${formatCodevalancheStudioProjectLocation(workspace.rootDir, input.homeDirectory ?? undefined)}`}
        onKeyDown={input.onReorderKey} onClick={input.onOpen}>
        <span className="cv-sb-head-icon"><CodevalancheStudioProjectIcon workspaceId={workspace.id} fallbackName={workspace.name} size={20} /></span>
        <span className="cv-sb-head-name">{workspace.name}</span>
      </Button>
      <div className="cv-sb-head-tools">
        {status.waiting ? <span className="cv-sb-attn cv-sb-home-status" data-testid="sidebar-project-status">{formatCodevalancheStudioNumber(status.waiting)}</span>
          : status.working ? <span className="cv-tabs-ring cv-sb-home-status" data-testid="sidebar-project-status" title={studioT("studio.projectTabs.working")} /> : null}
        <Button variant="native" size="unstyled" type="button" className={cn("cv-sb-project-create", PLATFORM_FOCUS_RING_INSET_CLASS)} data-testid="sidebar-project-favorite"
          aria-label={studioT(input.favorite ? "studio.boards.removeFavorite" : "studio.boards.addFavorite")} aria-pressed={input.favorite}
          title={studioT(input.favorite ? "studio.boards.removeFavorite" : "studio.boards.addFavorite")} onClick={input.onToggleFavorite}>
          <Star aria-hidden="true" fill={input.favorite ? "currentColor" : "none"} />
        </Button>
        <span className="cv-sb-head-more">{input.options}</span>
        {input.renderCreate(<Button variant="native" size="unstyled" type="button" className={cn("cv-sb-project-create", PLATFORM_FOCUS_RING_INSET_CLASS)}
          aria-label={studioT("studio.core.newTask")} title={studioT("studio.core.newTask")} data-testid="sidebar-project-create">
          <Plus aria-hidden="true" />
        </Button>)}
      </div>
    </div>
  </div>
}
