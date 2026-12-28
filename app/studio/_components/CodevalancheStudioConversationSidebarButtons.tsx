import { Files, Gamepad2, LayoutGrid, MessagesSquare, Search as SearchIcon, SquarePen, Workflow, type IconComponent as LucideIcon } from "@/components/ui/icons"
import { CodevalancheArcadeLauncher } from "./CodevalancheArcadeGate"
import type { ReactNode } from "react"
import { ARCADE_NAME } from "@/lib/localization/arcade/names.ts"
import { Button } from "@/components/ui/button"
import { BusyIndicator } from "@/components/ui/screen-states"
import { cn } from "@/lib/utils"
import { translateCodevalancheStudio as studioT } from "@/lib/localization/codevalancheStudioLocalization"
import type { CodevalancheWorkspaceSummary } from "@/lib/codevalanche/workspace/workspaceTypes.ts"
import {
  PLATFORM_FOCUS_RING_INSET_CLASS,
  PLATFORM_TRANSITION_COLORS_CLASS,
} from "@/lib/ui/interaction-styles"
import { openCodevalancheStudioBoardProject, showCodevalancheStudioHomeBoard, type CodevalancheStudioHomeBoard } from "./codevalancheStudioHomeBoardsStore.ts"
import { CodevalancheStudioNavigationRail } from "./CodevalancheStudioNavigationRail"

/** Shared look for the sidebar's top-level action rows and menu triggers. */
const SIDEBAR_ACTION_BUTTON_CLASS = cn(
  "cv-studio-sidebar-action",
  "flex h-[var(--codevalanche-density-row-height)] w-full items-center justify-start gap-[var(--codevalanche-density-row-gap)] rounded-[var(--ui-radius-sm)] px-3 text-left text-platform-label font-medium text-[var(--cv-fg)] ui-hover-surface disabled:cursor-not-allowed disabled:opacity-50",
  PLATFORM_TRANSITION_COLORS_CLASS,
  PLATFORM_FOCUS_RING_INSET_CLASS,
)

export function SidebarActionButton(input: {
  icon: LucideIcon
  label: string
  disabled?: boolean
  onClick: () => void
}) {
  const Icon = input.icon
  return (
    <Button
      variant="unstyled"
      size="unstyled"
      type="button"
      onClick={input.onClick}
      disabled={input.disabled}
      className={SIDEBAR_ACTION_BUTTON_CLASS}
    >
      <Icon className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
      <span className="truncate">{input.label}</span>
    </Button>
  )
}

export function CodevalancheStudioSidebarHeader({
  showCodevalancheIdentity, newBarEnabled, homeBoard, creating,
  onStartNewTask, onOpenSearch, onOpenAutomations,
}: {
  showCodevalancheIdentity: boolean
  newBarEnabled: boolean
  homeBoard: CodevalancheStudioHomeBoard | null
  creating: boolean
  onStartNewTask: () => void
  onOpenSearch: () => void
  onOpenAutomations: () => void
}) {
  return (
    <>
      {showCodevalancheIdentity ? (
        <div
          data-testid="codevalanche-studio-sidebar-identity"
          // `mb-2.5` rather than `mb-1`: the wordmark sits 12px below the window
          // strip and used to sit 9px above the first nav row, so it read as
          // belonging to "New task" instead of heading the column. The two gaps
          // now match (owner direction 2026-08-30).
          className="mb-2 flex h-8 shrink-0 items-center px-3 text-[var(--cv-fg)]"
        >
          {/* Wordmark only (owner direction 2026-08-29): no logo tile, larger type.
              A SCALE STEP, not a pixel literal. The class was
              `text-platform-body text-platform-body`, and the platform class wins the
              cascade — `.text-platform-body` is a plain rule in globals.css, so
              the arbitrary value never applied and the wordmark rendered at
              14px however it was written. `text-platform-h3` is 18px and moves
              with the user's type scale (owner 2026-08-30: "prea mic"). */}
          <span className="truncate text-platform-h3 font-semibold tracking-tight">{studioT("studio.controls.palette.groupApp")}</span>
          {newBarEnabled ? null : <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            data-testid="sidebar-header-search"
            aria-label={studioT("studio.sidebar.search")}
            title={studioT("studio.sidebar.search")}
            onClick={onOpenSearch}
            className={`ms-auto flex h-8 w-8 shrink-0 items-center justify-center rounded-[var(--cv-radius-control)] text-[var(--cv-fg-muted)] transition-colors ui-hover-surface ${PLATFORM_FOCUS_RING_INSET_CLASS}`}
          >
            <SearchIcon className="size-[var(--cv-icon)]" aria-hidden="true" />
          </Button>}
        </div>
      ) : null}
      <div className="relative pb-2">
        <div className="space-y-1">
          {/* "New task" opens the task; it does not interrogate the user
              first. It used to raise a menu asking WHERE the task lives, but
              a fresh draft already shows a project picker in the composer
              (showProjectPicker = isNewConversationDraft), so the question was
              asked twice and the first time came before the user had seen
              anything at all. One click now lands on the new task with the
              choice still open beside the prompt (owner 2026-08-31). */}
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            disabled={creating}
            data-testid="sidebar-new-task"
            aria-label={studioT(newBarEnabled ? "studio.boards.newShort" : "studio.core.newTask")}
            title={studioT(newBarEnabled ? "studio.boards.newShort" : "studio.core.newTask")}
            onClick={() => onStartNewTask()}
            className={SIDEBAR_ACTION_BUTTON_CLASS}
          >
            {creating
              ? <span className="shrink-0 text-[var(--cv-fg-muted)]"><BusyIndicator decorative /></span>
              : <SquarePen className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />}
            <span className="truncate">{studioT(newBarEnabled ? "studio.boards.newShort" : "studio.core.newTask")}</span>
          </Button>
          <CodevalancheStudioSidebarSecondaryActions
            newBarEnabled={newBarEnabled}
            showCodevalancheIdentity={showCodevalancheIdentity}
            homeBoard={homeBoard}
            onOpenSearch={onOpenSearch}
            onOpenAutomations={onOpenAutomations}
          />
        </div>
      </div>
    </>
  )
}

function CodevalancheStudioSidebarSecondaryActions(input: {
  newBarEnabled: boolean
  showCodevalancheIdentity: boolean
  homeBoard: CodevalancheStudioHomeBoard | null
  onOpenSearch: () => void
  onOpenAutomations: () => void
}) {
  return (
    <>
      {input.newBarEnabled || !input.showCodevalancheIdentity ? (
        <SidebarActionButton
          icon={SearchIcon}
          label={studioT("studio.sidebar.search")}
          onClick={input.onOpenSearch}
        />
      ) : null}
      {input.newBarEnabled ? null : (
        <SidebarActionButton
          icon={Workflow}
          label={studioT("studio.sidebar.automations")}
          onClick={input.onOpenAutomations}
        />
      )}
      {input.newBarEnabled ? (
        <>
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            data-testid="sidebar-board-projects"
            aria-pressed={input.homeBoard === "projects"}
            title={studioT("studio.boards.projects")}
            onClick={() => showCodevalancheStudioHomeBoard("projects")}
            className={SIDEBAR_ACTION_BUTTON_CLASS}
          >
            <LayoutGrid className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
            <span className="truncate">{studioT("studio.boards.projects")}</span>
          </Button>
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            data-testid="sidebar-board-conversations"
            aria-pressed={input.homeBoard === "conversations"}
            title={studioT("studio.boards.conversations")}
            onClick={() => showCodevalancheStudioHomeBoard("conversations")}
            className={SIDEBAR_ACTION_BUTTON_CLASS}
          >
            <MessagesSquare className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
            <span className="truncate">{studioT("studio.boards.conversations")}</span>
          </Button>
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            data-testid="sidebar-board-pages"
            aria-pressed={input.homeBoard === "pages"}
            title={studioT("studio.artifacts.pages")}
            onClick={() => showCodevalancheStudioHomeBoard("pages")}
            className={SIDEBAR_ACTION_BUTTON_CLASS}
          >
            <Files className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
            <span className="truncate">{studioT("studio.artifacts.pages")}</span>
          </Button>
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            data-testid="sidebar-board-arcade"
            aria-pressed={input.homeBoard === "arcade"}
            title={ARCADE_NAME}
            onClick={() => showCodevalancheStudioHomeBoard("arcade")}
            className={SIDEBAR_ACTION_BUTTON_CLASS}
          >
            <Gamepad2 className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
            <span className="truncate">{ARCADE_NAME}</span>
          </Button>
          <Button
            variant="unstyled"
            size="unstyled"
            type="button"
            data-testid="sidebar-board-automations"
            aria-pressed={input.homeBoard === "automations"}
            title={studioT("studio.sidebar.automations")}
            onClick={() => showCodevalancheStudioHomeBoard("automations")}
            className={SIDEBAR_ACTION_BUTTON_CLASS}
          >
            <Workflow className="size-[var(--cv-icon)] shrink-0 text-[var(--cv-fg-muted)]" />
            <span className="truncate">{studioT("studio.sidebar.automations")}</span>
          </Button>
        </>
      ) : null}
    </>
  )
}

/** Arcade lives beside the navigation: in the rail when there is one, here when there is none. */
export function CodevalancheStudioSidebarWithoutRail({ children }: { children: ReactNode }) {
  return <>{children}<CodevalancheArcadeLauncher /></>
}

export function CodevalancheStudioSidebarRailFrame(input: {
  contextHidden: boolean
  homeBoard: CodevalancheStudioHomeBoard | null
  projectWorkspaces: CodevalancheWorkspaceSummary[]
  orderedWorkspaces: CodevalancheWorkspaceSummary[]
  pinnedProjectIds: Record<string, true>
  focusedProjectId: string | null
  selectedWorkspaceId: string
  revealProject: (workspaceId: string) => void
  navigateToProjectLanding: (workspaceId: string) => Promise<void>
  account: ReactNode
  sidebar: ReactNode
}) {
  return (
    <div className="cv-studio-navigation-layout" data-context-hidden={input.contextHidden}>
      <CodevalancheStudioNavigationRail
        board={input.homeBoard}
        projects={input.projectWorkspaces}
        favorites={input.orderedWorkspaces.filter((workspace) => input.pinnedProjectIds[workspace.id] === true)}
        selectedProjectId={!input.homeBoard ? input.focusedProjectId ?? input.selectedWorkspaceId : null}
        onOpenProject={(workspaceId) => {
          if (workspaceId === input.selectedWorkspaceId) openCodevalancheStudioBoardProject(workspaceId)
          input.revealProject(workspaceId)
          void input.navigateToProjectLanding(workspaceId)
        }}
        footer={input.account}
      />
      {input.sidebar}
    </div>
  )
}
